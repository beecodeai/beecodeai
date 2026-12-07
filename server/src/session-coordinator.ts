import { randomUUID } from 'node:crypto'
import { and, eq, isNull } from 'drizzle-orm'
import type { DaemonClient } from './daemon-client.js'
import type { ServerOrm } from './db/database.js'
import { computers, sessions } from './db/schema.js'
import { logCatch } from './log-catch.js'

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
    let row: { computerId: number } | undefined
    try {
      ;[row] = await this.db
        .select({ computerId: sessions.computerId })
        .from(sessions)
        .where(eq(sessions.id, sessionId))
    } catch (error) {
      // 调用方是 fire-and-forget 的请求路径：读失败不能让 rejection 冒出去，
      // 交还给 run() 的重试退避。
      logCatch('session-coordinator.endSession', error)
      this.enqueueSession(sessionId)
      return
    }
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

  /**
   * 新 Daemon 实例接管后按目标态恢复：对该 Computer 所有 active 会话重新 ensure。
   * 是否真的物化 runtime 由 Daemon 用本机事实过滤（返回 disposition=noop 表示无工作）。
   * 与 enqueueComputer 一样是 best-effort 的入队，不保证单次投递成功；失败会走 run 的重试退避。
   */
  recoverComputer(computerId: number) {
    if (this.stopped) return
    void this.trackQuery(async () => {
      const rows = await this.db
        .select({ id: sessions.id })
        .from(sessions)
        .innerJoin(computers, eq(computers.id, sessions.computerId))
        .where(
          and(
            eq(sessions.computerId, computerId),
            eq(sessions.desiredState, 'active'),
            isNull(computers.deletedAt),
          ),
        )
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
    // 调用方（daemon 注册/恢复、会话收尾）是 fire-and-forget：查询失败必须在内部收口，
    // 不能变成 unhandledRejection。
    const running = work()
      .catch((error: unknown) => logCatch('session-coordinator.query', error))
      .finally(() => this.queryJobs.delete(running))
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
        const ensured = await this.client.ensure(
          row.computerId,
          { sessionId: id, taskId: row.taskId, agentId: row.agentId },
          requestId,
          controller.signal,
        )
        // Daemon 判定该会话当前没有工作时会返回 noop（未物化 runtime），此时不能再调
        // eventsAvailable——没有 entry 会 SessionNotFound。
        if (ensured.disposition !== 'noop')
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
