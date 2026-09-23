import { and, asc, eq, isNotNull, isNull, lte } from 'drizzle-orm'
import { z } from 'zod'
import { type DaemonClient, DaemonClientError } from './daemon-client.js'
import type { ServerOrm } from './db/database.js'
import { computers, sessions, tasks } from './db/schema.js'

/** Closed Task Daemon-materialization cleanup delay, in seconds. */
export const DEFAULT_TASK_TTL_SECONDS = 3 * 24 * 60 * 60

export interface CleanerOptions {
  ttlSeconds: number
  now?: () => number
  intervalMs?: number
}
const cleanupResponse = z.object({ status: z.enum(['cleaned', 'already-cleaned']) }).strict()

export class Cleaner {
  private timer?: ReturnType<typeof setInterval>
  private stopped = false
  private inFlight: AbortController | undefined
  private running?: Promise<void>

  constructor(
    private readonly db: ServerOrm,
    private readonly client: DaemonClient,
    private readonly options: CleanerOptions,
  ) {}

  start() {
    if (this.timer || this.stopped || this.options.ttlSeconds === 0) return
    void this.tick()
    this.timer = setInterval(() => void this.tick(), this.options.intervalMs ?? 60_000)
  }

  async stop() {
    this.stopped = true
    if (this.timer) clearInterval(this.timer)
    delete this.timer
    this.inFlight?.abort()
    await this.running?.catch(() => undefined)
  }

  tick(): Promise<void> {
    if (this.running) return this.running
    if (this.stopped || this.options.ttlSeconds === 0) return Promise.resolve()
    const controller = new AbortController()
    this.inFlight = controller
    const running = this.runTick(controller.signal).finally(() => {
      if (this.running === running) delete this.running
      if (this.inFlight === controller) this.inFlight = undefined
    })
    this.running = running
    return running
  }

  private async runTick(signal: AbortSignal) {
    const cutoff = this.now() - this.options.ttlSeconds * 1000
    const rows = await this.db
      .select({ id: tasks.id })
      .from(tasks)
      .where(
        and(
          eq(tasks.status, 'closed'),
          isNotNull(tasks.closedAt),
          lte(tasks.closedAt, cutoff),
          isNull(tasks.cleanedAt),
        ),
      )
      .orderBy(asc(tasks.closedAt), asc(tasks.id))
    // 同一 tick 内已判定断线的 Computer 不再重复尝试；每 Computer 每 tick 只落一条聚合 warn。
    const offline = new Map<number, number>()
    for (const task of rows) {
      if (signal.aborted) break
      if (await this.cleanTask(task.id, signal, offline)) await this.markCleaned(task.id)
    }
    if (signal.aborted) return
    for (const [computerId, skippedTasks] of offline) {
      console.warn(
        JSON.stringify({
          level: 'warn',
          component: 'cleaner',
          phase: 'remote',
          computerId,
          skippedTasks,
          error: 'ComputerOffline',
        }),
      )
    }
  }

  /** 调用每个相关 Computer 清理 Task，返回该 Task 是否已全部清理成功。 */
  private async cleanTask(
    taskId: number,
    signal: AbortSignal,
    offline: Map<number, number>,
  ): Promise<boolean> {
    const rows = await this.db
      .selectDistinct({ id: computers.id })
      .from(sessions)
      .innerJoin(computers, eq(computers.id, sessions.computerId))
      // 已删除 Computer 的隧道永久断开，其 task root 不可达也不该拖住水位。
      .where(and(eq(sessions.taskId, taskId), isNull(computers.deletedAt)))
      .orderBy(asc(computers.id))
    let allCleaned = true
    for (const computer of rows) {
      const skipped = offline.get(computer.id)
      if (skipped !== undefined) {
        offline.set(computer.id, skipped + 1)
        allCleaned = false
        continue
      }
      try {
        await this.client.transient(
          computer.id,
          'task/cleanup',
          { taskId },
          cleanupResponse,
          crypto.randomUUID(),
          signal,
        )
      } catch (error) {
        if (signal.aborted) return false
        allCleaned = false
        if (error instanceof DaemonClientError && error.code === 'ComputerOffline') {
          offline.set(computer.id, 1)
        } else {
          console.error(
            JSON.stringify({
              level: 'error',
              component: 'cleaner',
              taskId,
              computerId: computer.id,
              phase: 'remote',
              error: String(error),
            }),
          )
        }
      }
    }
    return allCleaned
  }

  private async markCleaned(taskId: number): Promise<void> {
    await this.db
      .update(tasks)
      .set({ cleanedAt: this.now() })
      .where(and(eq(tasks.id, taskId), eq(tasks.status, 'closed')))
  }

  private now() {
    return this.options.now?.() ?? Date.now()
  }
}
