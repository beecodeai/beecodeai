import type Database from 'better-sqlite3'

type Status = 'not_running' | 'preparing' | 'idle' | 'turn_running' | 'ended' | 'failed'
type Publish = (event: { type: 'session.updated'; session: Record<string, unknown> }) => void
export class StatusProjector {
  private readonly tails = new Map<string, Promise<void>>()
  private stopped = false
  constructor(
    private readonly db: Database.Database,
    private readonly pull: (sessionId: string) => Promise<Status>,
    private readonly publish: Publish,
  ) {}
  refresh(id: string) {
    return this.queue(id, async () => this.commit(id, await this.pull(id)))
  }
  async applyInventory(
    computerId: string,
    items: Array<{ session_id: string; last_status: Status }>,
  ) {
    const found = new Set(items.map((x) => x.session_id))
    if (found.size !== items.length) throw new Error('InvalidDaemonResponse')
    const center = this.db
      .prepare('SELECT id FROM sessions WHERE computer_id=?')
      .all(computerId) as { id: string }[]
    if (items.some((item) => !center.some((row) => row.id === item.session_id)))
      throw new Error('InvalidDaemonResponse')
    for (const item of items)
      await this.queue(item.session_id, async () => this.commit(item.session_id, item.last_status))
    for (const row of center)
      if (!found.has(row.id))
        await this.queue(row.id, async () => this.commit(row.id, 'not_running'))
  }
  async stop() {
    this.stopped = true
    await Promise.allSettled(this.tails.values())
    this.tails.clear()
  }
  private queue(id: string, work: () => Promise<void>) {
    if (this.stopped) return Promise.reject(new Error('StatusProjectorStopped'))
    const previous = this.tails.get(id) ?? Promise.resolve()
    const next = previous.catch(() => {}).then(work)
    this.tails.set(id, next)
    return next.finally(() => {
      if (this.tails.get(id) === next) this.tails.delete(id)
    })
  }
  private commit(id: string, status: Status) {
    if (this.stopped) return
    const at = Date.now()
    this.db
      .prepare('UPDATE sessions SET last_status=?,last_status_at=?,updated_at=? WHERE id=?')
      .run(status, at, at, id)
    const session = this.db.prepare('SELECT * FROM sessions WHERE id=?').get(id) as
      | Record<string, unknown>
      | undefined
    if (session) this.publish({ type: 'session.updated', session })
  }
}
