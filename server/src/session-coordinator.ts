import { randomUUID } from 'node:crypto'
import type Database from 'better-sqlite3'
import type { DaemonClient } from './daemon-client.js'
import type { StatusProjector } from './status-projector.js'

type Job = {
  dirty: boolean
  attempt: number
  endpointOverride?: string
  timer?: NodeJS.Timeout
  controller?: AbortController
  running?: Promise<void>
}
export class SessionCoordinator {
  private readonly jobs = new Map<string, Job>()
  private readonly inventoryJobs = new Map<
    string,
    { controller: AbortController; running: Promise<void> }
  >()
  private stopped = false
  constructor(
    private readonly db: Database.Database,
    private readonly client: DaemonClient,
    private readonly retryBaseMs = 250,
    private readonly retryMaxMs = 30_000,
    private readonly random: () => number = Math.random,
    private readonly statusProjector?: StatusProjector,
  ) {}
  enqueueSession(sessionId: string, endpointOverride?: string) {
    if (this.stopped) return
    const current = this.jobs.get(sessionId)
    if (current) {
      current.dirty = true
      if (endpointOverride) current.endpointOverride = endpointOverride
      return
    }
    const job: Job = { dirty: false, attempt: 0, ...(endpointOverride ? { endpointOverride } : {}) }
    this.jobs.set(sessionId, job)
    this.launch(sessionId, job)
  }
  enqueueTask(taskId: string) {
    for (const r of this.db.prepare('SELECT id FROM sessions WHERE task_id=?').all(taskId) as {
      id: string
    }[])
      this.enqueueSession(r.id)
  }
  wakeTask(taskId: string) {
    for (const r of this.db
      .prepare("SELECT id FROM sessions WHERE task_id=? AND desired_state='active'")
      .all(taskId) as { id: string }[])
      this.enqueueSession(r.id)
  }
  async endSession(sessionId: string, action: 'close' | 'abandon', requestId: string) {
    const row = this.db
      .prepare(
        `SELECT c.daemon_endpoint FROM sessions s JOIN computers c ON c.id=s.computer_id WHERE s.id=?`,
      )
      .get(sessionId) as { daemon_endpoint: string | null } | undefined
    if (!row?.daemon_endpoint) {
      this.enqueueSession(sessionId)
      return
    }
    try {
      if (action === 'close') await this.client.close(row.daemon_endpoint, sessionId, requestId)
      else await this.client.abandon(row.daemon_endpoint, sessionId, requestId)
    } catch {
      this.enqueueSession(sessionId)
    }
  }
  enqueueComputer(computerId: string) {
    if (this.stopped || this.inventoryJobs.has(computerId)) return
    const controller = new AbortController()
    const running = this.refreshInventory(computerId, controller.signal).finally(() => {
      this.inventoryJobs.delete(computerId)
      if (this.stopped) return
      for (const row of this.db
        .prepare('SELECT id FROM sessions WHERE computer_id=?')
        .all(computerId) as { id: string }[])
        this.enqueueSession(row.id)
    })
    this.inventoryJobs.set(computerId, { controller, running })
  }
  startup() {
    for (const r of this.db
      .prepare('SELECT id FROM computers WHERE deleted_at IS NULL AND daemon_endpoint IS NOT NULL')
      .all() as { id: string }[])
      this.enqueueComputer(r.id)
  }

  private async refreshInventory(computerId: string, signal: AbortSignal) {
    if (!this.statusProjector || this.stopped) return
    const row = this.db
      .prepare('SELECT daemon_endpoint FROM computers WHERE id=? AND deleted_at IS NULL')
      .get(computerId) as { daemon_endpoint: string | null } | undefined
    if (!row?.daemon_endpoint) return
    try {
      const result = await this.client.status(row.daemon_endpoint, undefined, randomUUID(), signal)
      await this.statusProjector.applyInventory(
        computerId,
        result.sessions.map((item) => ({
          session_id: item.session_id,
          last_status: item.last_status,
        })),
      )
    } catch {
      /* offline or malformed inventory preserves the old projection */
    }
  }
  async stop() {
    this.stopped = true
    const jobs = [...this.jobs.values()]
    const inventoryJobs = [...this.inventoryJobs.values()]
    for (const job of inventoryJobs) job.controller.abort()
    for (const job of jobs) {
      if (job.timer) clearTimeout(job.timer)
      job.controller?.abort()
    }
    await Promise.allSettled([
      ...jobs.flatMap((job) => (job.running ? [job.running] : [])),
      ...inventoryJobs.map((job) => job.running),
    ])
    this.jobs.clear()
    this.inventoryJobs.clear()
    await this.statusProjector?.stop()
  }
  private launch(id: string, job: Job) {
    const running = this.run(id, job).finally(() => {
      if (job.running === running) delete job.running
    })
    job.running = running
  }
  private async run(id: string, job: Job) {
    if (this.stopped || this.jobs.get(id) !== job) return
    job.dirty = false
    const row = this.db
      .prepare(
        `SELECT s.*,c.daemon_endpoint,c.deleted_at FROM sessions s JOIN computers c ON c.id=s.computer_id WHERE s.id=?`,
      )
      .get(id) as Record<string, unknown> | undefined
    if (!row) {
      this.jobs.delete(id)
      return
    }
    const endpoint = job.endpointOverride ?? (row.daemon_endpoint as string | null)
    if (!endpoint) {
      this.jobs.delete(id)
      return
    }
    try {
      const rid = randomUUID(),
        controller = new AbortController()
      job.controller = controller
      if (row.desired_state === 'active' && row.deleted_at === null) {
        await this.client.ensure(
          endpoint,
          { session_id: id, task_id: String(row.task_id), agent_id: String(row.agent_id) },
          rid,
          controller.signal,
        )
        await this.client.eventsAvailable(endpoint, id, rid, controller.signal)
      } else
        await this.client.stop(
          endpoint,
          { session_id: id, reason: String(row.desired_reason ?? 'computer_deleted') },
          rid,
          controller.signal,
        )
      delete job.controller
      job.attempt = 0
      if (job.dirty) {
        this.launch(id, job)
      } else this.jobs.delete(id)
    } catch {
      delete job.controller
      if (this.stopped || this.jobs.get(id) !== job) return
      const backoff = Math.min(this.retryMaxMs, this.retryBaseMs * 2 ** job.attempt++)
      const jitter = Math.floor(backoff * 0.25 * this.random())
      const delay = Math.min(this.retryMaxMs, backoff + jitter)
      job.timer = setTimeout(() => {
        delete job.timer
        this.launch(id, job)
      }, delay)
    }
  }
}
