import type Database from 'better-sqlite3'

type Status = 'not_running' | 'preparing' | 'idle' | 'turn_running' | 'ended' | 'failed'
type Publish = (event: { type: 'session.updated'; session: Record<string, unknown> }) => void
export class StatusProjector {
  private readonly tails = new Map<string, Promise<void>>()
  private stopped = false
  private readonly acknowledgements = new Map<string, Status>()
  constructor(
    private readonly db: Database.Database,
    private readonly pull: (sessionId: string) => Promise<Status>,
    private readonly publish: Publish,
  ) {}
  acknowledgedStatus(id: string): Status | undefined {
    return this.acknowledgements.get(id)
  }
  async acknowledge(id: string): Promise<Status> {
    const status = await this.refresh(id)
    this.acknowledgements.set(id, status)
    return status
  }
  refresh(id: string): Promise<Status> {
    return this.queue(id, async () => {
      const status = await this.pull(id)
      this.commit(id, status)
      return status
    })
  }
  async applyInventory(
    computerId: string,
    items: Array<{ sessionId: string; lastStatus: Status }>,
  ) {
    const found = new Set(items.map((x) => x.sessionId))
    if (found.size !== items.length) throw new Error('InvalidDaemonResponse')
    const center = this.db
      .prepare('SELECT id FROM sessions WHERE computerId=?')
      .all(computerId) as { id: string }[]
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
  private queue<T>(id: string, work: () => Promise<T>): Promise<T> {
    if (this.stopped) return Promise.reject(new Error('StatusProjectorStopped'))
    const previous = this.tails.get(id) ?? Promise.resolve()
    const next = previous.catch(() => {}).then(work)
    const tail = next.then(
      () => undefined,
      () => undefined,
    )
    this.tails.set(id, tail)
    return next.finally(() => {
      if (this.tails.get(id) === tail) this.tails.delete(id)
    })
  }
  private commit(id: string, status: Status) {
    if (this.stopped) return
    const at = Date.now()
    this.db
      .prepare('UPDATE sessions SET lastStatus=?,lastStatusAt=?,updatedAt=? WHERE id=?')
      .run(status, at, at, id)
    const session = this.db.prepare('SELECT * FROM sessions WHERE id=?').get(id) as
      | Record<string, unknown>
      | undefined
    if (session) this.publish({ type: 'session.updated', session })
  }
}
