import { and, asc, eq, isNotNull, lte } from 'drizzle-orm'
import { z } from 'zod'
import type { DaemonClient } from './daemon-client.js'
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
        and(eq(tasks.status, 'closed'), isNotNull(tasks.closedAt), lte(tasks.closedAt, cutoff)),
      )
      .orderBy(asc(tasks.closedAt), asc(tasks.id))
    for (const task of rows) await this.cleanTask(task.id, signal)
  }

  private async cleanTask(taskId: number, signal: AbortSignal) {
    const rows = await this.db
      .selectDistinct({
        id: computers.id,
        daemonEndpoint: computers.daemonEndpoint,
        computerToken: computers.computerToken,
      })
      .from(sessions)
      .innerJoin(computers, eq(computers.id, sessions.computerId))
      .where(eq(sessions.taskId, taskId))
      .orderBy(asc(computers.id))
    for (const computer of rows) {
      try {
        if (!computer.daemonEndpoint || !computer.computerToken) throw new Error('ComputerOffline')
        await this.client.transient(
          computer.daemonEndpoint,
          computer.computerToken,
          'task/cleanup',
          { taskId },
          cleanupResponse,
          crypto.randomUUID(),
          signal,
        )
      } catch (error) {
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

  private now() {
    return this.options.now?.() ?? Date.now()
  }
}
