/**
 * Daemon 任务根清理扫描器。
 *
 * 枚举本机 tasks/*，把 taskId 批量交给 Server 判定（closed + 超 TTL），只删除
 * Server 明确返回的集合。fail-closed：Server 不可达/响应异常一律不删，下一轮重试；
 * 不做任何本地 TTL 兜底判定。
 *
 * 待 root 回收的任务用 `<dataRoot>/task-cleanup/<taskId>` 标记文件记录（单真源）；
 * getStatus 的 pending 由标记推导（入队时间写在文件内容里，重启不丢），
 * 内存只留 lastRunAt/lastSuccessAt 等观测秒表。
 */

import type { Dirent } from 'node:fs'
import { readdir } from 'node:fs/promises'
import { getBeecodeaiDir } from '../env-config'
import {
  enqueueTaskCleanup,
  listTaskCleanups,
  removeTaskCleanup,
  type TaskCleanupMarker,
} from './task-cleanup-queue'
import { tasksRoot } from './task-paths'

export const DEFAULT_TASK_SWEEP_INTERVAL_MS = 5 * 60_000
/** 单轮整体上限；到点后在循环边界停止并重排下一轮。 */
export const TASK_SWEEP_ROUND_TIMEOUT_MS = 2 * 60_000
/** 单个 root 删除的等待上限；超时只停止等待，底层操作仍留在 in-flight 集合内。 */
export const TASK_SWEEP_ITEM_TIMEOUT_MS = 60_000
export const TASK_SWEEP_BATCH_SIZE = 200

/** 标记队列的 pending 原因固定为 root 属主残留。 */
const PERMISSION_DENIED_MESSAGE = '删除失败：目录内有 root 属主残留（权限不足）'

type SweepOutcome = 'cleaned' | 'failed'
type SweepResult = SweepOutcome | 'pending'

export type TaskCleanupReasonCode =
  | 'permission-denied'
  | 'subvolume-delete-failed'
  | 'busy'
  | 'server-unreachable'
  | 'unknown'

/** 任务目录清理观测快照：只回答"在不在工作 / 有没有卡住 / 为什么"。 */
export interface TaskCleanupStatus {
  status: 'ok' | 'blocked' | 'unavailable'
  /** 已超宽限期、仍删不掉的任务数 */
  pendingCount: number
  /** 最早一个失败任务从首次失败起算的时长；无失败为 null */
  oldestPendingAgeMs: number | null
  lastRunAt: number | null
  lastSuccessAt: number | null
  reasonCode: TaskCleanupReasonCode | null
  reasonMessage: string | null
}

interface TaskCleanupFailure {
  firstSeenAt: number
  reasonCode: TaskCleanupReasonCode
  reasonMessage: string
}

/** 整轮失败：候选确认来自 Server，用于区分 server-unreachable 与本地错误。 */
class TaskSweepRoundError extends Error {
  constructor(readonly originalError: unknown) {
    super('Server 请求失败')
    this.name = 'TaskSweepRoundError'
  }
}

/** 连续整轮失败多少轮后把状态判为 unavailable（默认 2 轮，避免单次抖动）。 */
const TASK_CLEANUP_ROUND_FAILURE_GRACE = 2

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function isReasonCode(value: string): value is TaskCleanupReasonCode {
  return (
    value === 'permission-denied' ||
    value === 'subvolume-delete-failed' ||
    value === 'busy' ||
    value === 'server-unreachable' ||
    value === 'unknown'
  )
}

/** 从 cleanupTask 抛出的错误取出归类；session-manager 已把归类放进 RpcError.data。 */
function extractCleanupFailure(
  error: unknown,
): Pick<TaskCleanupFailure, 'reasonCode' | 'reasonMessage'> {
  const data = (error as { data?: unknown } | null | undefined)?.data
  if (data && typeof data === 'object') {
    const record = data as { reasonCode?: unknown; reasonMessage?: unknown }
    if (typeof record.reasonCode === 'string' && isReasonCode(record.reasonCode)) {
      return {
        reasonCode: record.reasonCode,
        reasonMessage:
          typeof record.reasonMessage === 'string' && record.reasonMessage.length > 0
            ? record.reasonMessage
            : errorMessage(error),
      }
    }
  }
  return { reasonCode: 'unknown', reasonMessage: errorMessage(error) }
}

export interface TaskSweepDependencies {
  /** 扫描周期；默认 5min。 */
  intervalMs?: number
  /** 首次扫描延迟；默认 min(周期, 60s)。 */
  firstDelayMs?: number
  roundTimeoutMs?: number
  itemTimeoutMs?: number
  batchSize?: number
  listTaskIds?: () => Promise<number[]>
  /** Server 判定；signal 由本轮 deadline 触发。 */
  requestCandidates: (taskIds: number[], signal: AbortSignal) => Promise<number[]>
  cleanupTask: (taskId: number) => Promise<unknown>
  taskCleanups?: TaskCleanupQueueDeps
  now?: () => number
  logger?: (event: Record<string, unknown>) => void
}

/** 标记队列依赖；默认指向当前部署的 `<dataRoot>/task-cleanup`。 */
export interface TaskCleanupQueueDeps {
  list(): Promise<TaskCleanupMarker[]>
  enqueue(taskId: number, now: number): Promise<void>
  remove(taskId: number): Promise<void>
}

function defaultTaskCleanups(): TaskCleanupQueueDeps {
  return {
    list: () => listTaskCleanups(getBeecodeaiDir()),
    enqueue: (taskId, now) => enqueueTaskCleanup(getBeecodeaiDir(), taskId, now),
    remove: (taskId) => removeTaskCleanup(getBeecodeaiDir(), taskId),
  }
}

function isSafeTaskId(value: number): boolean {
  return Number.isSafeInteger(value) && value > 0
}

/** 枚举本机 tasks 根下的数字目录（Btrfs 子卷或普通目录）。 */
export async function listLocalTaskIds(): Promise<number[]> {
  let entries: Dirent[]
  try {
    entries = await readdir(tasksRoot(), { withFileTypes: true })
  } catch (error) {
    if ((error as { code?: string }).code === 'ENOENT') return []
    throw error
  }
  const ids: number[] = []
  for (const entry of entries) {
    if (!entry.isDirectory() || !/^[1-9][0-9]*$/.test(entry.name)) continue
    const id = Number(entry.name)
    if (isSafeTaskId(id)) ids.push(id)
  }
  return ids.sort((a, b) => a - b)
}

export class TaskSweep {
  private readonly intervalMs: number
  private readonly firstDelayMs: number
  private readonly roundTimeoutMs: number
  private readonly itemTimeoutMs: number
  private readonly batchSize: number
  private readonly listTaskIds: () => Promise<number[]>
  private readonly requestCandidates: TaskSweepDependencies['requestCandidates']
  private readonly cleanupTask: TaskSweepDependencies['cleanupTask']
  private readonly taskCleanups: TaskCleanupQueueDeps
  private readonly now: () => number
  private readonly logger: (event: Record<string, unknown>) => void
  /** 同 task 的删除操作只允许一个在途；超时后仍保留到真正 settle。 */
  private readonly inFlight = new Map<number, Promise<SweepOutcome>>()
  /** 标记文件的内存镜像：每轮从磁盘刷新；pending 从它推导，重启后随首轮恢复。 */
  private markers: TaskCleanupMarker[] = []
  private lastRunAt: number | null = null
  private lastSuccessAt: number | null = null
  private consecutiveRoundFailures = 0
  private lastRoundFailure: { reasonCode: TaskCleanupReasonCode; reasonMessage: string } | null =
    null
  /** 超过多少个扫描周期仍未删掉才算"卡住"；默认 3 个周期（默认 15 分钟）。 */
  private readonly stuckGraceMs: number
  private timer: ReturnType<typeof setTimeout> | null = null
  private roundAbort: AbortController | null = null
  /** start() 幂等标记：与 timer 无关，避免轮次进行中重连再次排链。 */
  private started = false
  private stopped = false

  constructor(deps: TaskSweepDependencies) {
    this.intervalMs = deps.intervalMs ?? DEFAULT_TASK_SWEEP_INTERVAL_MS
    this.firstDelayMs = deps.firstDelayMs ?? Math.min(this.intervalMs, 60_000)
    this.roundTimeoutMs = deps.roundTimeoutMs ?? TASK_SWEEP_ROUND_TIMEOUT_MS
    this.itemTimeoutMs = deps.itemTimeoutMs ?? TASK_SWEEP_ITEM_TIMEOUT_MS
    this.batchSize = deps.batchSize ?? TASK_SWEEP_BATCH_SIZE
    this.stuckGraceMs = this.intervalMs * 3
    this.listTaskIds = deps.listTaskIds ?? listLocalTaskIds
    this.requestCandidates = deps.requestCandidates
    this.cleanupTask = deps.cleanupTask
    this.taskCleanups = deps.taskCleanups ?? defaultTaskCleanups()
    this.now = deps.now ?? Date.now
    this.logger =
      deps.logger ??
      ((event) => {
        const line = JSON.stringify(event)
        if (event.level === 'warn' || event.level === 'error') console.error(line)
        else console.log(line)
      })
  }

  start(): void {
    if (this.stopped || this.started) return
    this.started = true
    this.scheduleNext(this.firstDelayMs)
  }

  /** 停机：停止重排，并给在途删除一个有界等待。 */
  async stop(timeoutMs = 5_000): Promise<void> {
    this.stopped = true
    if (this.timer) clearTimeout(this.timer)
    this.timer = null
    this.roundAbort?.abort()
    const pending = Promise.allSettled([...this.inFlight.values()])
    await Promise.race([
      pending,
      new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, timeoutMs)
        timer.unref?.()
      }),
    ])
  }

  /** 清理观测快照；只读、无副作用。pending 由标记队列的内存镜像推导。 */
  getStatus(): TaskCleanupStatus {
    const now = this.now()
    const oldestPendingAgeMs =
      this.markers.length > 0
        ? now - Math.min(...this.markers.map((marker) => marker.enqueuedAt))
        : null
    const pending = this.markers.filter((marker) => now - marker.enqueuedAt >= this.stuckGraceMs)

    if (this.lastRunAt === null) {
      return {
        status: 'unavailable',
        pendingCount: 0,
        oldestPendingAgeMs,
        lastRunAt: null,
        lastSuccessAt: this.lastSuccessAt,
        reasonCode: null,
        reasonMessage: '清理扫描尚未运行',
      }
    }
    if (pending.length > 0) {
      return {
        status: 'blocked',
        pendingCount: pending.length,
        oldestPendingAgeMs,
        lastRunAt: this.lastRunAt,
        lastSuccessAt: this.lastSuccessAt,
        reasonCode: 'permission-denied',
        reasonMessage: PERMISSION_DENIED_MESSAGE,
      }
    }
    if (now - this.lastRunAt > this.stuckGraceMs) {
      return {
        status: 'unavailable',
        pendingCount: 0,
        oldestPendingAgeMs,
        lastRunAt: this.lastRunAt,
        lastSuccessAt: this.lastSuccessAt,
        reasonCode: null,
        reasonMessage: '清理扫描已停止运行',
      }
    }
    if (this.consecutiveRoundFailures >= TASK_CLEANUP_ROUND_FAILURE_GRACE) {
      return {
        status: 'unavailable',
        pendingCount: 0,
        oldestPendingAgeMs,
        lastRunAt: this.lastRunAt,
        lastSuccessAt: this.lastSuccessAt,
        reasonCode: this.lastRoundFailure?.reasonCode ?? 'unknown',
        reasonMessage: this.lastRoundFailure?.reasonMessage ?? '清理暂停',
      }
    }
    return {
      status: 'ok',
      pendingCount: 0,
      oldestPendingAgeMs,
      lastRunAt: this.lastRunAt,
      lastSuccessAt: this.lastSuccessAt,
      reasonCode: null,
      reasonMessage: null,
    }
  }

  private scheduleNext(delayMs = this.intervalMs): void {
    // 同一时刻只允许一个已排定时器，保证全局只有一条扫描链。
    if (this.stopped || this.timer) return
    this.timer = setTimeout(() => void this.runRound(), delayMs)
    this.timer.unref?.()
  }

  private recordCleanupSuccess(_taskId: number, result: unknown): void {
    if ((result as { status?: unknown } | null | undefined)?.status === 'cleaned') {
      this.lastSuccessAt = this.now()
    }
  }

  private async recordTaskFailure(taskId: number, error: unknown): Promise<void> {
    const failure = extractCleanupFailure(error)
    this.logger({
      level: 'warn',
      component: 'daemon-task-sweep',
      phase: 'task',
      taskId,
      reasonCode: failure.reasonCode,
      error: errorMessage(error),
    })
    // 只有权限不足需要 root；写标记后由 host 的 root-tick 回收。
    if (failure.reasonCode !== 'permission-denied') return
    const now = this.now()
    await this.taskCleanups.enqueue(taskId, now)
    this.markers = [
      ...this.markers.filter((marker) => marker.taskId !== taskId),
      { taskId, enqueuedAt: now, attemptedAt: now },
    ]
  }

  private recordRoundFailure(error: unknown): void {
    this.consecutiveRoundFailures += 1
    this.lastRoundFailure =
      error instanceof TaskSweepRoundError
        ? { reasonCode: 'server-unreachable', reasonMessage: '无法连接服务端确认待清理任务' }
        : { reasonCode: 'unknown', reasonMessage: errorMessage(error) }
  }

  private async runRound(): Promise<void> {
    this.timer = null
    if (this.stopped) return
    const startedAt = this.now()
    let scanned = 0
    let cleaned = 0
    let failed = 0
    let pending = 0
    const roundAbort = new AbortController()
    this.roundAbort = roundAbort
    const roundTimer = setTimeout(() => roundAbort.abort(), this.roundTimeoutMs)
    roundTimer.unref?.()
    const allowedIds = new Set<number>()
    let roundError: unknown = null
    try {
      const ids = await this.listTaskIds()
      scanned = ids.length
      const presentIds = new Set(ids)
      this.markers = await this.taskCleanups.list()
      // 目录已不存在：确定的物理事实，任何一轮都清标记并计 cleaned（不受 Server 抖动影响）。
      for (const marker of [...this.markers]) {
        if (!presentIds.has(marker.taskId)) {
          await this.taskCleanups.remove(marker.taskId)
          this.markers = this.markers.filter((item) => item.taskId !== marker.taskId)
          cleaned += 1
        }
      }
      const markerIds = new Set(this.markers.map((marker) => marker.taskId))
      for (let offset = 0; offset < ids.length; offset += this.batchSize) {
        if (this.stopped || roundAbort.signal.aborted) break
        const batch = ids.slice(offset, offset + this.batchSize)
        let cleanable: number[]
        try {
          cleanable = await this.requestCandidates(batch, roundAbort.signal)
        } catch (error) {
          throw new TaskSweepRoundError(error)
        }
        const allowed = new Set(cleanable)
        for (const id of allowed) allowedIds.add(id)
        for (const id of batch) {
          if (this.stopped || roundAbort.signal.aborted) break
          if (!allowed.has(id)) continue
          // 已有待 root 回收的标记：不抢（避免与 root-tick 并发删同一子卷）。
          if (markerIds.has(id)) {
            pending += 1
            continue
          }
          if (this.inFlight.has(id)) {
            pending += 1
            continue
          }
          const outcome = this.cleanupTask(id).then<SweepOutcome, SweepOutcome>(
            (result) => {
              this.recordCleanupSuccess(id, result)
              return 'cleaned'
            },
            async (error) => {
              await this.recordTaskFailure(id, error).catch((enqueueError) => {
                this.logger({
                  level: 'error',
                  component: 'daemon-task-sweep',
                  phase: 'task',
                  taskId: id,
                  error: `enqueue task cleanup marker failed: ${errorMessage(enqueueError)}`,
                })
              })
              return 'failed' as const
            },
          )
          this.inFlight.set(id, outcome)
          void outcome.finally(() => {
            if (this.inFlight.get(id) === outcome) this.inFlight.delete(id)
          })
          const result: SweepResult = await Promise.race([
            outcome,
            new Promise<'pending'>((resolve) => {
              const timer = setTimeout(() => resolve('pending'), this.itemTimeoutMs)
              timer.unref?.()
            }),
          ])
          if (result === 'cleaned') cleaned += 1
          else if (result === 'failed') failed += 1
          else pending += 1
        }
      }
    } catch (error) {
      roundError = error
      this.recordRoundFailure(error)
      failed += 1
      this.logger({
        level: 'warn',
        component: 'daemon-task-sweep',
        phase: 'round',
        error: String(error),
      })
    } finally {
      if (roundError === null && !this.stopped && !roundAbort.signal.aborted) {
        // 只有整轮成功确认候选后，才清「已非候选」（reopen）标记；"目录已不存在"已在前面清。
        for (const marker of [...this.markers]) {
          if (!allowedIds.has(marker.taskId)) {
            await this.taskCleanups.remove(marker.taskId)
            this.markers = this.markers.filter((item) => item.taskId !== marker.taskId)
          }
        }
        this.consecutiveRoundFailures = 0
        this.lastRoundFailure = null
      }
      clearTimeout(roundTimer)
      this.lastRunAt = this.now()
      if (this.roundAbort === roundAbort) this.roundAbort = null
      if (scanned > 0 || cleaned > 0 || failed > 0 || pending > 0)
        this.logger({
          level: 'info',
          component: 'daemon-task-sweep',
          phase: 'round',
          scanned,
          cleaned,
          failed,
          pending,
          elapsedMs: this.now() - startedAt,
        })
      this.scheduleNext()
    }
  }
}
