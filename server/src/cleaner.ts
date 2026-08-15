import type Database from 'better-sqlite3'
import { z } from 'zod'
import type { DaemonClient } from './daemon-client.js'

export interface CleanerOptions {
  attachmentDir: string
  ttlMs: number
  now?: () => number
  intervalMs?: number
}
const cleanupResponse = z.object({ status: z.enum(['cleaned', 'already-cleaned']) }).strict()
export class Cleaner {
  private running = false
  private timer?: ReturnType<typeof setInterval>
  private stopped = false
  private inFlight: AbortController | undefined
  constructor(
    private readonly db: Database.Database,
    private readonly client: DaemonClient,
    private readonly options: CleanerOptions,
  ) {}
  start() {
    if (this.timer || this.stopped || this.options.ttlMs === 0) return
    void this.tick()
    this.timer = setInterval(() => void this.tick(), this.options.intervalMs ?? 60_000)
  }
  async stop() {
    this.stopped = true
    if (this.timer) clearInterval(this.timer)
    delete this.timer
    this.inFlight?.abort()
    while (this.running) await new Promise((resolve) => setTimeout(resolve, 1))
  }
  async tick() {
    if (this.running || this.stopped || this.options.ttlMs === 0) return
    this.running = true
    this.inFlight = new AbortController()
    try {
      const cutoff = this.now() - this.options.ttlMs
      const tasks = this.db
        .prepare(
          "SELECT id FROM tasks WHERE status='closed' AND closedAt IS NOT NULL AND closedAt<=? ORDER BY closedAt,id",
        )
        .all(cutoff) as Array<{ id: string }>
      for (const task of tasks) await this.cleanTask(task.id, this.inFlight.signal)
    } finally {
      this.inFlight = undefined
      this.running = false
    }
  }
  private async cleanTask(taskId: string, signal: AbortSignal) {
    const computers = this.db
      .prepare(
        `SELECT DISTINCT c.id,c.daemonEndpoint FROM sessions s JOIN computers c ON c.id=s.computerId WHERE s.taskId=? ORDER BY c.id`,
      )
      .all(taskId) as Array<{ id: string; daemonEndpoint: string | null }>
    for (const computer of computers) {
      try {
        if (!computer.daemonEndpoint) throw new Error('ComputerOffline')
        await this.client.transient(
          computer.daemonEndpoint,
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
