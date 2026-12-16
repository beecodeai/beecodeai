import { and, asc, count, desc, eq, inArray, isNotNull, isNull } from 'drizzle-orm'
import { applyCheckupManifest } from './cloud-manifest.js'
import type { ServerDatabase } from './db/database.js'
import {
  agents,
  computers,
  type EngineObservation,
  repos,
  sessions,
  taskEvents,
  tasks,
  teams,
  users,
} from './db/schema.js'

/** 站点 checkup 的 11 个业务字段；字段口径见提案 3.4。 */
export interface CheckupPayload {
  serverId: string
  buildId: string | null
  stage: CheckupStage
  blockedBy: CheckupBlockedBy | null
  computersCount: number
  onlineComputersCount: number
  tasksCount: number
  usersCount: number
  gitReposCount: number
  lastTaskActiveAt: number | null
  runtimeTypes: string | null
}

export type CheckupStage = 'uninitialized' | 'initialized' | 'agentCreated' | 'firstRunPassed'
export type CheckupBlockedBy =
  | 'computer_offline'
  | 'engine_failed'
  | 'model_failed'
  | 'first_run_failed'

export interface CheckupInput {
  readonly db: ServerDatabase
  readonly serverId: string
  readonly buildId?: string
  readonly isInitialized: () => Promise<boolean>
  readonly isComputerReachable: (computerId: number) => boolean
}

interface ComputerObservation {
  id: number
  lastEngineStatesJson: Record<string, EngineObservation> | null
  lastModelTestStatus: string | null
}

function hasAvailable(states: Record<string, EngineObservation> | null): boolean {
  return states !== null && Object.values(states).includes('available')
}

function hasFailed(states: Record<string, EngineObservation> | null): boolean {
  return states !== null && Object.values(states).includes('failed')
}

/**
 * 采集一次 checkup 快照。任何查询失败都直接抛出，由调用方整次放弃——
 * 不发半截或全 null 的行，避免把站点报表里的 latest 覆盖成空值。
 */
export async function collectCheckup(input: CheckupInput): Promise<CheckupPayload> {
  const db = input.db
  const initialized = await input.isInitialized()

  const computerRows: ComputerObservation[] = await db.orm
    .select({
      id: computers.id,
      lastEngineStatesJson: computers.lastEngineStatesJson,
      lastModelTestStatus: computers.lastModelTestStatus,
    })
    .from(computers)
    .where(isNull(computers.deletedAt))
    .orderBy(asc(computers.id))
  const reachable = new Map(computerRows.map((row) => [row.id, input.isComputerReachable(row.id)]))
  const onlineComputerIds = computerRows.filter((row) => reachable.get(row.id)).map((row) => row.id)

  const agentRows = await db.orm
    .select({ id: agents.id, computerId: agents.computerId, runtimeType: agents.runtimeType })
    .from(agents)
    .where(isNull(agents.deletedAt))
    .orderBy(asc(agents.id))

  const scope = and(isNull(repos.deletedAt), eq(teams.isSystem, false))
  const [comment] = await db.orm
    .select({ id: taskEvents.id })
    .from(taskEvents)
    .innerJoin(tasks, eq(tasks.id, taskEvents.taskId))
    .innerJoin(repos, eq(repos.id, tasks.repoId))
    .innerJoin(teams, eq(teams.id, tasks.teamId))
    .where(and(scope, eq(taskEvents.type, 'comment'), eq(taskEvents.authorType, 'agent')))
    .limit(1)

  const stage: CheckupStage = !initialized
    ? 'uninitialized'
    : agentRows.length === 0
      ? 'initialized'
      : comment
        ? 'firstRunPassed'
        : 'agentCreated'

  const [taskCountRow] = await db.orm
    .select({ value: count() })
    .from(tasks)
    .innerJoin(repos, eq(repos.id, tasks.repoId))
    .innerJoin(teams, eq(teams.id, tasks.teamId))
    .where(scope)
  const [latestTask] = await db.orm
    .select({ updatedAt: tasks.updatedAt })
    .from(tasks)
    .innerJoin(repos, eq(repos.id, tasks.repoId))
    .innerJoin(teams, eq(teams.id, tasks.teamId))
    .where(scope)
    .orderBy(desc(tasks.updatedAt))
    .limit(1)
  const [userCountRow] = await db.orm
    .select({ value: count() })
    .from(users)
    .where(
      and(eq(users.status, 'active'), isNotNull(users.passwordHash), eq(users.isReadOnly, false)),
    )
  const [gitRepoCountRow] = await db.orm
    .select({ value: count() })
    .from(repos)
    .innerJoin(teams, eq(teams.id, repos.teamId))
    .where(
      and(
        inArray(repos.repoType, ['git', 'builtin_gitea']),
        isNull(repos.deletedAt),
        isNull(repos.archivedAt),
        eq(teams.isSystem, false),
      ),
    )

  const scopeComputer =
    stage === 'initialized' && onlineComputerIds.length > 0
      ? computerRows.find((row) => row.id === onlineComputerIds[0])
      : undefined
  const scopeAgent = stage === 'agentCreated' && agentRows.length > 0 ? agentRows[0] : undefined

  let blockedBy: CheckupBlockedBy | null = null
  if (stage === 'initialized' || stage === 'agentCreated') {
    const offline =
      stage === 'initialized'
        ? onlineComputerIds.length === 0
        : scopeAgent !== undefined && !reachable.get(scopeAgent.computerId)
    if (offline) blockedBy = 'computer_offline'
    else if (stage === 'initialized' && scopeComputer) {
      const states = scopeComputer.lastEngineStatesJson
      if (!hasAvailable(states) && hasFailed(states)) blockedBy = 'engine_failed'
      else if (scopeComputer.lastModelTestStatus === 'failed') blockedBy = 'model_failed'
    } else if (stage === 'agentCreated' && scopeAgent) {
      const states = computerRows.find(
        (row) => row.id === scopeAgent.computerId,
      )?.lastEngineStatesJson
      const state = states?.[scopeAgent.runtimeType]
      if (state === 'failed' || state === 'unavailable') blockedBy = 'engine_failed'
      else {
        const [failedSession] = await db.orm
          .select({ id: sessions.id })
          .from(sessions)
          .innerJoin(teams, eq(teams.id, sessions.teamId))
          .innerJoin(repos, eq(repos.id, sessions.repoId))
          .where(
            and(
              eq(sessions.agentId, scopeAgent.id),
              inArray(sessions.lastStatus, ['failed', 'turn_error']),
              isNull(repos.deletedAt),
              eq(teams.isSystem, false),
            ),
          )
          .limit(1)
        if (failedSession) blockedBy = 'first_run_failed'
      }
    }
  }

  const runtimeTypes = [...new Set(agentRows.map((row) => row.runtimeType))].sort().join(',')

  return {
    serverId: input.serverId,
    buildId: input.buildId ?? null,
    stage,
    blockedBy,
    computersCount: computerRows.length,
    onlineComputersCount: onlineComputerIds.length,
    tasksCount: Number(taskCountRow?.value ?? 0),
    usersCount: Number(userCountRow?.value ?? 0),
    gitReposCount: Number(gitRepoCountRow?.value ?? 0),
    lastTaskActiveAt: latestTask ? latestTask.updatedAt : null,
    runtimeTypes: runtimeTypes === '' ? null : runtimeTypes,
  }
}

export interface CheckupServiceOptions extends CheckupInput {
  readonly origin: string
  /** 服务器级开关：返回 false 时本次不发请求；读取失败按关闭处理。 */
  readonly isUsageStatsEnabled?: () => Promise<boolean>
  readonly firstDelayMs?: number
  readonly intervalMs?: number
  readonly timeoutMs?: number
  readonly fetcher?: typeof fetch
}

export const CHECKUP_FIRST_DELAY_MS = 60_000
export const CHECKUP_INTERVAL_MS = 24 * 60 * 60 * 1000
const CHECKUP_TIMEOUT_MS = 10_000

/** 站点每日 checkup：启动后一次 + 每 24h 一次，网络或云端故障重试一次，不阻塞启动。 */
export class CheckupService {
  private delayTimer: ReturnType<typeof setTimeout> | null = null
  private intervalTimer: ReturnType<typeof setInterval> | null = null
  private running: Promise<void> | null = null

  constructor(private readonly options: CheckupServiceOptions) {}

  start(): void {
    if (this.delayTimer !== null || this.intervalTimer !== null) return
    const firstDelayMs = this.options.firstDelayMs ?? CHECKUP_FIRST_DELAY_MS
    this.delayTimer = setTimeout(() => void this.ensureFirstReport(), firstDelayMs)
    this.delayTimer.unref?.()
  }

  /** 下载只能提前首轮，之后只等正在进行的上报，不因反复下载而额外采集。 */
  async ensureFirstReport(): Promise<void> {
    if (this.delayTimer === null) {
      await this.running
      return
    }
    clearTimeout(this.delayTimer)
    this.delayTimer = null
    this.intervalTimer = setInterval(
      () => void this.reportOnce(),
      this.options.intervalMs ?? CHECKUP_INTERVAL_MS,
    )
    this.intervalTimer.unref?.()
    await this.reportOnce()
  }

  stop(): void {
    if (this.delayTimer !== null) clearTimeout(this.delayTimer)
    if (this.intervalTimer !== null) clearInterval(this.intervalTimer)
    this.delayTimer = null
    this.intervalTimer = null
  }

  reportOnce(): Promise<void> {
    this.running ??= this.report().finally(() => {
      this.running = null
    })
    return this.running
  }

  private async enabled(): Promise<boolean> {
    if (!this.options.isUsageStatsEnabled) return true
    try {
      return await this.options.isUsageStatsEnabled()
    } catch (error) {
      console.info(
        '[checkup] 读取运行统计开关失败，本次跳过',
        error instanceof Error ? error.message : 'unknown',
      )
      return false
    }
  }

  private async send(body: string): Promise<Response | null> {
    const fetcher = this.options.fetcher ?? fetch
    const post = () =>
      fetcher(`${this.options.origin}/api/server/checkup`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body,
        signal: AbortSignal.timeout(this.options.timeoutMs ?? CHECKUP_TIMEOUT_MS),
      })
    try {
      const response = await post()
      if (response.status !== 408 && response.status < 500) return response
      console.info(`[checkup] HTTP ${response.status}，1 秒后重试`)
      void response.body?.cancel().catch(() => undefined)
    } catch (error) {
      console.info(
        '[checkup] 请求失败，1 秒后重试',
        error instanceof Error ? error.message : 'unknown',
      )
    }
    await new Promise((resolve) => setTimeout(resolve, 1000))
    if (!(await this.enabled())) return null
    return post()
  }

  private async report(): Promise<void> {
    try {
      if (!(await this.enabled())) return
      const payload = await collectCheckup(this.options)
      const response = await this.send(JSON.stringify(payload))
      if (!response) return
      if (!response.ok) {
        // 非 2xx 视为本次没有配置；读掉 body 释放连接。中断（ECONNRESET / terminated / 超时 abort）不影响本次跳过，也没有诊断价值。
        await response.text().catch(() => undefined)
        console.info(`[checkup] 检查配置更新（HTTP ${response.status}），本次跳过`)
        return
      }
      // 响应只用于暂存云端下发的服务端配置；解析或暂存失败只记 info，不算上报失败。
      let responseBody: unknown
      try {
        responseBody = await response.json()
      } catch {
        console.info('[checkup] 检查配置更新响应不合法，本次跳过')
        return
      }
      try {
        if (!(await applyCheckupManifest(this.options.db.orm, responseBody))) {
          console.info('[checkup] 检查配置更新：本次没有可用的服务端配置')
        }
      } catch (error) {
        console.info(
          '[checkup] 检查配置更新暂存失败，本次跳过',
          error instanceof Error ? error.message : 'unknown',
        )
      }
    } catch (error) {
      // 云端同步可选：失败只记 info，不升级为告警。
      console.info(
        '[checkup] 检查配置更新失败，本次跳过',
        error instanceof Error ? error.message : 'unknown',
      )
    }
  }
}
