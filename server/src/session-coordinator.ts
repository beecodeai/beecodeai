import { randomUUID } from 'node:crypto'
import type Database from 'better-sqlite3'
import type { DaemonClient } from './daemon-client.js'
export class SessionCoordinator {
  private readonly pending = new Map<string, NodeJS.Timeout>()
  private stopped = false
  constructor(
    private readonly db: Database.Database,
    private readonly client: DaemonClient,
    private readonly retryBaseMs = 250,
    private readonly retryMaxMs = 30_000,
  ) {}
  enqueueSession(sessionId: string, endpointOverride?: string) {
    if (this.stopped || this.pending.has(sessionId)) return
    void this.run(sessionId, endpointOverride)
  }
  enqueueTask(taskId: string) {
    const rows = this.db.prepare('SELECT id FROM sessions WHERE task_id=?').all(taskId) as {
      id: string
    }[]
    for (const r of rows) this.enqueueSession(r.id)
  }
  wakeTask(taskId: string) {
    const rows = this.db
      .prepare("SELECT id FROM sessions WHERE task_id=? AND desired_state='active'")
      .all(taskId) as { id: string }[]
    for (const r of rows) this.enqueueSession(r.id)
  }
  async endSession(sessionId: string, action: 'close' | 'abandon', requestId: string) {
    const row = this.db
      .prepare(
        `SELECT s.*,c.daemon_endpoint FROM sessions s JOIN computers c ON c.id=s.computer_id WHERE s.id=?`,
      )
      .get(sessionId) as Record<string, unknown> | undefined
    const endpoint = row?.daemon_endpoint as string | null | undefined
    if (!endpoint) {
      this.enqueueSession(sessionId)
      return
    }
    try {
      if (action === 'close') await this.client.close(endpoint, sessionId, requestId)
      else await this.client.abandon(endpoint, sessionId, requestId)
    } catch {
      this.enqueueSession(sessionId)
    }
  }
  enqueueComputer(computerId: string) {
    const rows = this.db.prepare('SELECT id FROM sessions WHERE computer_id=?').all(computerId) as {
      id: string
    }[]
    for (const r of rows) this.enqueueSession(r.id)
  }
  startup() {
    const rows = this.db
      .prepare('SELECT id FROM computers WHERE deleted_at IS NULL AND daemon_endpoint IS NOT NULL')
      .all() as { id: string }[]
    for (const r of rows) this.enqueueComputer(r.id)
  }
  stop() {
    this.stopped = true
    for (const t of this.pending.values()) clearTimeout(t)
    this.pending.clear()
  }
  private async run(id: string, override?: string, attempt = 0) {
    if (this.stopped) return
    const row = this.db
      .prepare(
        `SELECT s.*,c.daemon_endpoint,c.deleted_at FROM sessions s JOIN computers c ON c.id=s.computer_id WHERE s.id=?`,
      )
      .get(id) as Record<string, unknown> | undefined
    if (!row) return
    const endpoint = override ?? (row.daemon_endpoint as string | null)
    if (!endpoint) return
    try {
      const rid = randomUUID()
      if (row.desired_state === 'active' && row.deleted_at === null) {
        await this.client.ensure(
          endpoint,
          { session_id: id, task_id: String(row.task_id), agent_id: String(row.agent_id) },
          rid,
        )
        await this.client.eventsAvailable(endpoint, id, rid)
      } else
        await this.client.stop(
          endpoint,
          { session_id: id, reason: String(row.desired_reason ?? 'computer_deleted') },
          rid,
        )
      this.pending.delete(id)
    } catch {
      if (this.stopped) return
      const delay = Math.min(this.retryMaxMs, this.retryBaseMs * 2 ** attempt)
      const timer = setTimeout(() => {
        this.pending.delete(id)
        void this.run(id, override, attempt + 1)
      }, delay)
      this.pending.set(id, timer)
    }
  }
}
