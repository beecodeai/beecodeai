/**
 * Daemon 任务根清理扫描器。
 *
 * 枚举本机 tasks/*，把 taskId 批量交给 Server 判定（closed + 超 TTL），只删除
 * Server 明确返回的集合。fail-closed：Server 不可达/响应异常一律不删，下一轮重试；
 * 不做任何本地 TTL 兜底判定。
 */

import type { Dirent } from 'node:fs'
import { readdir } from 'node:fs/promises'
import { tasksRoot } from './task-paths'

export const DEFAULT_TASK_SWEEP_INTERVAL_MS = 5 * 60_000
/** 单轮整体上限；到点后在循环边界停止并重排下一轮。 */
export const TASK_SWEEP_ROUND_TIMEOUT_MS = 2 * 60_000
/** 单个 root 删除的等待上限；超时只停止等待，底层操作仍留在 in-flight 集合内。 */
export const TASK_SWEEP_ITEM_TIMEOUT_MS = 60_000
export const TASK_SWEEP_BATCH_SIZE = 200

type SweepOutcome = 'cleaned' | 'failed'
type SweepResult = SweepOutcome | 'pending'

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
  now?: () => number
  logger?: (event: Record<string, unknown>) => void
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
  private readonly now: () => number
  private readonly logger: (event: Record<string, unknown>) => void
  /** 同 task 的删除操作只允许一个在途；超时后仍保留到真正 settle。 */
  private readonly inFlight = new Map<number, Promise<SweepOutcome>>()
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
    this.listTaskIds = deps.listTaskIds ?? listLocalTaskIds
    this.requestCandidates = deps.requestCandidates
    this.cleanupTask = deps.cleanupTask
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

  private scheduleNext(delayMs = this.intervalMs): void {
    // 同一时刻只允许一个已排定时器，保证全局只有一条扫描链。
    if (this.stopped || this.timer) return
    this.timer = setTimeout(() => void this.runRound(), delayMs)
    this.timer.unref?.()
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
    try {
      const ids = await this.listTaskIds()
      scanned = ids.length
      for (let offset = 0; offset < ids.length; offset += this.batchSize) {
        if (this.stopped || roundAbort.signal.aborted) break
        const batch = ids.slice(offset, offset + this.batchSize)
        const cleanable = await this.requestCandidates(batch, roundAbort.signal)
        const allowed = new Set(cleanable)
        for (const id of batch) {
          if (this.stopped || roundAbort.signal.aborted) break
          if (!allowed.has(id)) continue
          if (this.inFlight.has(id)) {
            pending += 1
            continue
          }
          const outcome = this.cleanupTask(id).then<SweepOutcome, SweepOutcome>(
            () => 'cleaned',
            () => 'failed',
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
      failed += 1
      this.logger({
        level: 'warn',
        component: 'daemon-task-sweep',
        phase: 'round',
        error: String(error),
      })
    } finally {
      clearTimeout(roundTimer)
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
