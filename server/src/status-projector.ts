import { eq } from 'drizzle-orm'
import type { ServerOrm } from './db/database.js'
import { sessions } from './db/schema.js'

type Status =
  | 'not_running'
  | 'preparing'
  | 'idle'
  | 'turn_running'
  | 'turn_error'
  | 'ended'
  | 'failed'
type Publish = (event: { type: 'session.updated'; session: Record<string, unknown> }) => void

export class StatusProjector {
  private readonly tails = new Map<number, Promise<void>>()
  private stopped = false
  private readonly acknowledgements = new Map<number, Status>()

  constructor(
    private readonly db: ServerOrm,
    private readonly pull: (sessionId: number) => Promise<Status>,
    private readonly publish: Publish,
  ) {}

  acknowledgedStatus(id: number): Status | undefined {
    return this.acknowledgements.get(id)
  }

  async acknowledge(id: number): Promise<Status> {
    const status = await this.refresh(id)
    this.acknowledgements.set(id, status)
    return status
  }

  refresh(id: number): Promise<Status> {
    return this.queue(id, async () => {
      const status = await this.pull(id)
      await this.commit(id, status)
      return status
    })
  }

  async applyInventory(
    computerId: number,
    items: Array<{ sessionId: number; lastStatus: Status }>,
  ) {
    const found = new Set(items.map((item) => item.sessionId))
    if (found.size !== items.length) throw new Error('InvalidDaemonResponse')
    const center = await this.db
      .select({ id: sessions.id })
      .from(sessions)
      .where(eq(sessions.computerId, computerId))
    if (items.some((item) => !center.some((row) => row.id === item.sessionId)))
      throw new Error('InvalidDaemonResponse')
    for (const item of items)
      await this.queue(item.sessionId, async () => this.commit(item.sessionId, item.lastStatus))
    for (const row of center)
      if (!found.has(row.id))
        await this.queue(row.id, async () => this.commit(row.id, 'not_running'))
  }

  async stop() {
    this.stopped = true
    await Promise.allSettled(this.tails.values())
    this.tails.clear()
  }

  private queue<T>(id: number, work: () => Promise<T>): Promise<T> {
    if (this.stopped) return Promise.reject(new Error('StatusProjectorStopped'))
    const previous = this.tails.get(id) ?? Promise.resolve()
    const next = previous.catch(() => undefined).then(work)
    const tail = next.then(
      () => undefined,
      () => undefined,
    )
    this.tails.set(id, tail)
    return next.finally(() => {
      if (this.tails.get(id) === tail) this.tails.delete(id)
    })
  }

  private async commit(id: number, status: Status) {
    if (this.stopped) return
    const at = Date.now()
    const [session] = await this.db
      .update(sessions)
      .set({ lastStatus: status, lastStatusAt: at, updatedAt: at })
      .where(eq(sessions.id, id))
      .returning()
    if (session) this.publish({ type: 'session.updated', session })
  }
}
