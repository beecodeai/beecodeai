import { randomUUID } from 'node:crypto'
import { and, eq, isNotNull, isNull } from 'drizzle-orm'
import type { DaemonClient } from './daemon-client.js'
import type { ServerOrm } from './db/database.js'
import { computers, sessions } from './db/schema.js'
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
  private readonly jobs = new Map<number, Job>()
  private readonly inventoryJobs = new Map<
    number,
    { controller: AbortController; running: Promise<void> }
  >()
  private readonly queryJobs = new Set<Promise<void>>()
  private stopped = false

  constructor(
    private readonly db: ServerOrm,
    private readonly client: DaemonClient,
    private readonly retryBaseMs = 250,
    private readonly retryMaxMs = 30_000,
    private readonly random: () => number = Math.random,
    private readonly statusProjector?: StatusProjector,
  ) {}

  enqueueSession(sessionId: number, endpointOverride?: string) {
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

  enqueueTask(taskId: number): Promise<void> {
    return this.trackQuery(async () => {
      const rows = await this.db
        .select({ id: sessions.id })
        .from(sessions)
        .where(eq(sessions.taskId, taskId))
      for (const row of rows) this.enqueueSession(row.id)
    })
  }

  wakeTask(taskId: number): Promise<void> {
    return this.trackQuery(async () => {
      const rows = await this.db
        .select({ id: sessions.id })
        .from(sessions)
        .where(and(eq(sessions.taskId, taskId), eq(sessions.desiredState, 'active')))
      for (const row of rows) this.enqueueSession(row.id)
    })
  }

  async endSession(sessionId: number, action: 'close' | 'abandon', requestId: string) {
    const [row] = await this.db
      .select({ daemonEndpoint: computers.daemonEndpoint })
      .from(sessions)
      .innerJoin(computers, eq(computers.id, sessions.computerId))
      .where(eq(sessions.id, sessionId))
    if (!row?.daemonEndpoint) {
      this.enqueueSession(sessionId)
      return
    }
    try {
      if (action === 'close') await this.client.close(row.daemonEndpoint, sessionId, requestId)
      else await this.client.abandon(row.daemonEndpoint, sessionId, requestId)
    } catch {
      this.enqueueSession(sessionId)
    }
  }

  enqueueComputer(computerId: number) {
    if (this.stopped || this.inventoryJobs.has(computerId)) return
    const controller = new AbortController()
    const running = this.refreshInventory(computerId, controller.signal)
      .finally(async () => {
        this.inventoryJobs.delete(computerId)
        if (this.stopped) return
        const rows = await this.db
          .select({ id: sessions.id })
          .from(sessions)
          .where(eq(sessions.computerId, computerId))
        for (const row of rows) this.enqueueSession(row.id)
      })
      .catch(() => undefined)
    this.inventoryJobs.set(computerId, { controller, running })
  }

  startup(): Promise<void> {
    return this.trackQuery(async () => {
      const rows = await this.db
        .select({ id: computers.id })
        .from(computers)
        .where(and(isNull(computers.deletedAt), isNotNull(computers.daemonEndpoint)))
      for (const row of rows) this.enqueueComputer(row.id)
    })
  }

  private async refreshInventory(computerId: number, signal: AbortSignal) {
    if (!this.statusProjector || this.stopped) return
    const [row] = await this.db
      .select({ daemonEndpoint: computers.daemonEndpoint })
      .from(computers)
      .where(and(eq(computers.id, computerId), isNull(computers.deletedAt)))
    if (!row?.daemonEndpoint) return
    try {
      const result = await this.client.status(row.daemonEndpoint, undefined, randomUUID(), signal)
      await this.statusProjector.applyInventory(
        computerId,
        result.sessions.map((item) => ({ sessionId: item.sessionId, lastStatus: item.lastStatus })),
      )
    } catch {
      // Offline or malformed inventory preserves the previous projection.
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
      ...this.queryJobs,
    ])
    this.jobs.clear()
    this.inventoryJobs.clear()
    this.queryJobs.clear()
    await this.statusProjector?.stop()
  }

  private trackQuery(work: () => Promise<void>): Promise<void> {
    if (this.stopped) return Promise.resolve()
    const running = work().finally(() => this.queryJobs.delete(running))
    this.queryJobs.add(running)
    return running
  }

  private launch(id: number, job: Job) {
    const running = this.run(id, job).finally(() => {
      if (job.running === running) delete job.running
    })
    job.running = running
  }

  private async run(id: number, job: Job) {
    if (this.stopped || this.jobs.get(id) !== job) return
    job.dirty = false
    const [row] = await this.db
      .select({
        taskId: sessions.taskId,
        agentId: sessions.agentId,
        desiredState: sessions.desiredState,
        desiredReason: sessions.desiredReason,
        daemonEndpoint: computers.daemonEndpoint,
        deletedAt: computers.deletedAt,
      })
      .from(sessions)
      .innerJoin(computers, eq(computers.id, sessions.computerId))
      .where(eq(sessions.id, id))
    if (!row) {
      this.jobs.delete(id)
      return
    }
    const endpoint = job.endpointOverride ?? row.daemonEndpoint
    if (!endpoint) {
      this.jobs.delete(id)
      return
    }
    try {
      const requestId = randomUUID()
      const controller = new AbortController()
      job.controller = controller
      if (row.desiredState === 'active' && row.deletedAt === null) {
        await this.client.ensure(
          endpoint,
          { sessionId: id, taskId: row.taskId, agentId: row.agentId },
          requestId,
          controller.signal,
        )
        await this.client.eventsAvailable(endpoint, id, requestId, controller.signal)
      } else {
        await this.client.stop(
          endpoint,
          { sessionId: id, reason: row.desiredReason ?? 'computer_deleted' },
          requestId,
          controller.signal,
        )
      }
      delete job.controller
      job.attempt = 0
      if (job.dirty) this.launch(id, job)
      else this.jobs.delete(id)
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
