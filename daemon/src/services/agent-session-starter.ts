/**
 * Agent Session Starter — 低层 session 启动编排
 *
 * 提供"确保 agent 有可启动 session 并调度启动"的能力。
 * 本模块禁止 import handlers/task-event.ts / services/system-comment.ts。
 *
 * prepare 阶段的错误通过返回值上报，由 Coordinator 决定如何处理。
 */
import { randomUUID } from 'node:crypto'
import { getAgent } from '../db/agents'
import type { DrizzleDb } from '../db/database'
import { getDatabase } from '../db/database'
import type { RepoRow } from '../db/repos'
import { getRepo } from '../db/repos'
import {
  claimUnfinishedSession,
  getSession,
  listSessions,
  updateSessionWorkdir,
} from '../db/sessions'
import { getTask } from '../db/tasks'
import type { WorkerStartConfig } from '../runtime/worker/worker-protocol'
import type { SessionRegistry } from '../session/registry'
import { collectTaskCredentialIds } from './credential-collection'
import { materializeCredentials } from './credential-materializer'
import { ensureReferencedRepos } from './referenced-repo-cloner'
import { collectTaskRepoIds } from './repo-collection'
import { toSessionRowOut } from './session-status'
import {
  prepareLocalPath,
  prepareWorkdir,
  prepareWorkdirForAgent,
  resolveExistingSubdir,
} from './workdir'

export interface AgentSessionResult {
  sessionId: string | null
}

/** prepare 错误上报回调：由调用方注入，在后台 prepare 完成后异步调用 */
export type PrepareErrorReporter = (taskId: string, errors: string[]) => Promise<void>

/** runtime open 函数签名，由调用方注入以避免本模块对 session-lifecycle 的静态依赖 */
export type OpenRuntimeFn = (
  registry: SessionRegistry,
  sessionId: string,
  options?: {
    initialization?: WorkerStartConfig['initialization']
    onWarnings?(warnings: string[]): void
  },
) => Promise<void>

import type { SessionRowOut } from '../schemas/wire-outbound/sessions'

/** broadcastSessionCreated 的函数签名，由调用方注入以避免本模块对 handlers/broadcast 的静态依赖 */
export type BroadcastCreatedFn = (sessionRow: SessionRowOut) => void

/**
 * Prepare workdir + 调度启动 Agent（不写 system comment）。
 *
 * 返回 prepare 阶段的错误列表，调用方决定是否写 system comment。
 *
 * 流程（git 类型）：
 * 1. clone + cache hydrate
 * 2. clone 后验证 subdirectory，无效时 fallback 到 cloneRoot
 * 3. 启动 Agent runtime
 *
 * 流程（local_path 类型）：
 * 1. 展开 ~ + 自动创建目录
 * 2. 启动 Agent runtime
 */
export async function prepareAndStartAgent(
  registry: SessionRegistry,
  sessionId: string,
  cloneRoot: string,
  repo: RepoRow,
  agentId: string,
  openRuntime: OpenRuntimeFn,
): Promise<string[]> {
  const db = getDatabase()
  const errors: string[] = []

  if (repo.repo_type === 'local_path' && repo.local_path) {
    // local_path 类型：展开 ~ → 自动创建目录
    const { workdir: expandedPath, error } = prepareLocalPath(repo.local_path)
    if (error) {
      errors.push(error)
    }

    // 更新 session.workdir 为展开后的最终路径
    try {
      updateSessionWorkdir(db, sessionId, expandedPath)
    } catch (e) {
      console.error(`[agent-session-starter] Failed to update session workdir:`, e)
      errors.push(`更新工作目录失败: ${e instanceof Error ? e.message : String(e)}`)
    }
  } else if (repo.repo_type === 'test') {
    // test 类型（系统自检）：workdir 已由 prepareWorkdir 创建为空目录，跳过 clone/init.sh
  } else {
    // git 类型（默认）：只 clone/cache hydrate；Init 由登录后的 Worker 执行。
    const prepareErrors = await prepareWorkdirForAgent(cloneRoot, repo)
    errors.push(...prepareErrors)

    const effective = resolveExistingSubdir(cloneRoot, repo.subdirectory)
    if (effective.warning) errors.push(effective.warning)
    try {
      updateSessionWorkdir(db, sessionId, effective.cwd)
    } catch (e) {
      console.error(`[agent-session-starter] Failed to update session workdir:`, e)
      errors.push(`更新工作目录失败: ${e instanceof Error ? e.message : String(e)}`)
    }
  }

  // A manual/task stop may have ended the DB row while preparation was running.
  if (getSession(db, sessionId)?.ended_at !== null) return errors

  const initialization =
    repo.repo_type === 'git'
      ? {
          cloneRoot,
          allowInitScript: repo.allow_init_script ?? false,
          ...(repo.init_sh !== null && repo.init_sh !== undefined
            ? { dbCommand: repo.init_sh }
            : {}),
        }
      : undefined
  await openRuntime(registry, sessionId, {
    initialization,
    onWarnings: (warnings) => errors.push(...warnings),
  }).catch((error) => {
    const errorMsg = error instanceof Error ? error.message : String(error)
    console.error(`[agent-session-starter] Failed to start agent ${agentId}:`, errorMsg)
  })

  return errors
}

/**
 * 确保单个 agent 有活跃 session 并已调度启动（幂等）。
 *
 * 遗留产品 Session 辅助函数；不接入 Daemon SessionManager，也不拥有受管 Runtime 生命周期。
 *
 * 逻辑：
 * 1. 已有活跃 session（ended_at IS NULL）→ 幂等返回
 * 2. 有非 abandoned 的已关闭 session → reopen（保留上下文）
 * 3. 全部 abandoned / 无历史 → 创建新 session + prepare + start
 *
 * @returns session 的 ID 和 prepare 阶段错误列表
 */
export async function openAgentSessionSlot(
  registry: SessionRegistry,
  db: DrizzleDb,
  taskId: string,
  agentId: string,
  openRuntime: OpenRuntimeFn,
  broadcastCreated: BroadcastCreatedFn,
  opts?: {
    onPrepareErrors?: PrepareErrorReporter
    onDiskWarning?: (taskId: string, usedPercent: number) => Promise<void>
  },
): Promise<AgentSessionResult> {
  // 1. 检查已有活跃 session（幂等保护）
  const activeSessions = listSessions(db, { taskId, agentId }).filter((s) => s.ended_at === null)
  if (activeSessions.length > 0) {
    const session = activeSessions[0]
    // DB 显示活跃但 registry 中可能无 entry（daemon 重启等）→ 触发恢复
    const entry = registry.get(session.id)
    if (!entry) {
      try {
        await openRuntime(registry, session.id)
      } catch {
        // 恢复失败不阻塞，session 仍存在
      }
    }
    return { sessionId: session.id }
  }

  // 2. 尝试 reopen 非 abandoned 的已关闭 session（保留上下文）
  const closedSessions = listSessions(db, { taskId, agentId }).filter(
    (s) => s.ended_at !== null && s.ended_reason !== 'abandoned',
  )
  if (closedSessions.length > 0) {
    try {
      await openRuntime(registry, closedSessions[0].id)
    } catch (error) {
      const winner = listSessions(db, { taskId, agentId }).find(
        (session) => session.ended_at === null,
      )
      if (!winner) throw error
      if (!registry.get(winner.id)) await openRuntime(registry, winner.id)
      return { sessionId: winner.id }
    }
    // reopen 后检查是否成功变为活跃
    const sessions = listSessions(db, { taskId, agentId }).filter((s) => s.ended_at === null)
    if (sessions.length > 0) {
      return { sessionId: sessions[0].id }
    }
    // reopen 失败（可能正在 opening 中），使用原始 session ID
    return { sessionId: closedSessions[0].id }
  }

  // 3. 全部 abandoned 或无历史 session → 创建新 session
  const task = getTask(db, taskId)
  const repo = task ? getRepo(db, task.repo_id) : undefined
  const agent = getAgent(db, agentId)

  // 根据 repo 类型确定初始 workdir
  let workdir: string
  if (repo?.repo_type === 'local_path' && repo.local_path) {
    const { workdir: expandedPath } = prepareLocalPath(repo.local_path)
    workdir = expandedPath
  } else {
    workdir = await prepareWorkdir(agentId, taskId)
  }

  // A wake may have become stale while workdir preparation yielded.
  const currentTask = getTask(db, taskId)
  if (currentTask?.status !== 'open' || !currentTask.agent_ids.includes(agentId)) {
    return { sessionId: null }
  }

  const claim = claimUnfinishedSession(db, {
    id: randomUUID(),
    task_id: taskId,
    agent_id: agentId,
    workdir,
    runtime_type: agent?.runtime_type ?? 'claude',
  })
  const session = claim.session

  if (!claim.created) {
    const entry = registry.get(session.id)
    if (!entry) await openRuntime(registry, session.id)
    return { sessionId: session.id }
  }

  // 注册占位 entry + 广播
  registry.registerPlaceholder(session.id)
  broadcastCreated(toSessionRowOut(registry, session))

  // 物化 credentials
  const allDsIds = collectTaskCredentialIds(db, taskId)
  if (allDsIds.length > 0) {
    await materializeCredentials(db, taskId, allDsIds)
  }

  // 异步 prepare + 启动 Agent（后台执行，不阻塞调用方）
  const repoData: RepoRow =
    repo ??
    ({
      id: 'unknown',
      repo_type: 'git',
      git_url: null,
      branch: 'main',
      description: null,
      subdirectory: null,
      local_path: null,
      allow_init_script: false,
      init_sh: null,
      workdir_cache_json: null,
      credential_ids: [],
      created_at: 0,
      updated_at: 0,
    } as RepoRow)

  const onErrors = opts?.onPrepareErrors

  void (async () => {
    const errors: string[] = []

    // 克隆引用代码库（agent 启动前完成，确保首批 prompt 中路径已就绪）
    const allRepoIds = collectTaskRepoIds(db, taskId)
    if (allRepoIds.length > 0) {
      try {
        await ensureReferencedRepos(db, taskId, allRepoIds, task?.repo_id ?? '')
      } catch (err) {
        console.error(
          `[agent-session-starter] Failed to clone referenced repos for task ${taskId}:`,
          err,
        )
        errors.push(`引用代码库克隆失败: ${err instanceof Error ? err.message : String(err)}`)
      }
    }

    if (repo?.repo_type === 'local_path' && repo.local_path) {
      const { error } = prepareLocalPath(repo.local_path)
      if (error) errors.push(error)
      const more = await prepareAndStartAgent(
        registry,
        session.id,
        repoData.local_path!,
        repoData,
        agentId,
        openRuntime,
      )
      errors.push(...more)
    } else if (repo?.repo_type === 'local_path') {
      console.error(
        `[agent-session-starter] Repo ${repo.id} is local_path but local_path is null, falling back to cloneRoot`,
      )
      const cloneRoot = await prepareWorkdir(agentId, taskId)
      const more = await prepareAndStartAgent(
        registry,
        session.id,
        cloneRoot,
        repoData,
        agentId,
        openRuntime,
      )
      errors.push(...more)
    } else {
      const cloneRoot = await prepareWorkdir(agentId, taskId)
      const more = await prepareAndStartAgent(
        registry,
        session.id,
        cloneRoot,
        repoData,
        agentId,
        openRuntime,
      )
      errors.push(...more)
    }

    if (errors.length > 0 && onErrors) {
      onErrors(taskId, errors).catch((e) => {
        console.error(`[agent-session-starter] Failed to report prepare errors:`, e)
      })
    }
  })()

  return { sessionId: session.id }
}
