import { randomUUID } from 'node:crypto'
import { and, eq, isNull } from 'drizzle-orm'
import type { DaemonClient } from './daemon-client.js'
import type { ServerOrm } from './db/database.js'
import { computers, sessions } from './db/schema.js'

type Job = {
  dirty: boolean
  attempt: number
  timer?: NodeJS.Timeout
  controller?: AbortController
  running?: Promise<void>
}

export class SessionCoordinator {
  private readonly jobs = new Map<number, Job>()
  private readonly queryJobs = new Set<Promise<void>>()
  private stopped = false

  constructor(
    private readonly db: ServerOrm,
    private readonly client: DaemonClient,
    private readonly retryBaseMs = 250,
    private readonly retryMaxMs = 30_000,
    private readonly random: () => number = Math.random,
  ) {}

  enqueueSession(sessionId: number) {
    if (this.stopped) return
    const current = this.jobs.get(sessionId)
    if (current) {
      current.dirty = true
      return
    }
    const job: Job = { dirty: false, attempt: 0 }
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
      .select({ computerId: sessions.computerId })
      .from(sessions)
      .where(eq(sessions.id, sessionId))
    if (!row) {
      this.enqueueSession(sessionId)
      return
    }
    try {
      if (action === 'close') await this.client.close(row.computerId, sessionId, requestId)
      else await this.client.abandon(row.computerId, sessionId, requestId)
    } catch {
      this.enqueueSession(sessionId)
    }
  }

  enqueueComputer(computerId: number) {
    if (this.stopped) return
    void this.trackQuery(async () => {
      const rows = await this.db
        .select({ id: sessions.id })
        .from(sessions)
        .where(and(eq(sessions.computerId, computerId), eq(sessions.desiredState, 'ended')))
      for (const row of rows) this.enqueueSession(row.id)
    })
  }

  startup(): Promise<void> {
    return this.trackQuery(async () => {
      const rows = await this.db
        .select({ id: sessions.id })
        .from(sessions)
        .innerJoin(computers, eq(computers.id, sessions.computerId))
        .where(and(eq(sessions.desiredState, 'ended'), isNull(computers.deletedAt)))
      for (const row of rows) this.enqueueSession(row.id)
    })
  }

  async stop() {
    this.stopped = true
    const jobs = [...this.jobs.values()]
    for (const job of jobs) {
      if (job.timer) clearTimeout(job.timer)
      job.controller?.abort()
    }
    await Promise.allSettled([
      ...jobs.flatMap((job) => (job.running ? [job.running] : [])),
      ...this.queryJobs,
    ])
    this.jobs.clear()
    this.queryJobs.clear()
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
    let row:
      | {
          taskId: number
          agentId: number
          desiredState: string
          desiredReason: string | null
          lastStatus: string | null
          computerId: number
          deletedAt: number | null
        }
      | undefined
    try {
      const rows = await this.db
        .select({
          taskId: sessions.taskId,
          agentId: sessions.agentId,
          desiredState: sessions.desiredState,
          desiredReason: sessions.desiredReason,
          lastStatus: sessions.lastStatus,
          computerId: sessions.computerId,
          deletedAt: computers.deletedAt,
        })
        .from(sessions)
        .innerJoin(computers, eq(computers.id, sessions.computerId))
        .where(eq(sessions.id, id))
      row = rows[0]
    } catch {
      // 数据源不可用（停机/测试清理）：放弃本次调度，后续 wake/enqueue 会重新入队。
      this.jobs.delete(id)
      return
    }
    if (!row) {
      this.jobs.delete(id)
      return
    }
    if (
      row.desiredState === 'ended' &&
      (row.lastStatus === 'not_running' ||
        row.lastStatus === 'ended' ||
        row.lastStatus === 'failed')
    ) {
      this.jobs.delete(id)
      return
    }
    try {
      const requestId = randomUUID()
      const controller = new AbortController()
      job.controller = controller
      if (row.desiredState === 'active' && row.deletedAt === null) {
        await this.client.ensure(
          row.computerId,
          { sessionId: id, taskId: row.taskId, agentId: row.agentId },
          requestId,
          controller.signal,
        )
        await this.client.eventsAvailable(row.computerId, id, requestId, controller.signal)
      } else {
        await this.client.stop(
          row.computerId,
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
