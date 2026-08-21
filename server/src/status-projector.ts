import { eq } from 'drizzle-orm'
import type { ServerOrm } from './db/database.js'
import { computers, sessions } from './db/schema.js'
import { RpcError } from './rpc.js'

type Status =
  | 'not_running'
  | 'preparing'
  | 'idle'
  | 'turn_running'
  | 'turn_error'
  | 'ended'
  | 'failed'
type Publish = (event: { type: 'session.updated'; session: Record<string, unknown> }) => void

export interface ComputerStatusReport {
  computerId: number
  instanceId: string
  reportSeq: number
  sessions: Array<{ sessionId: number; lastStatus: Status }>
}

export class StatusProjector {
  constructor(
    private readonly db: ServerOrm,
    private readonly publish: Publish,
  ) {}

  async applyReport(report: ComputerStatusReport): Promise<void> {
    const updated = await this.db.transaction(async (tx) => {
      const [computer] = await tx
        .select()
        .from(computers)
        .where(eq(computers.id, report.computerId))
        .for('update')
      if (!computer)
        throw new RpcError('ComputerNotFound', 'Computer not found', {
          computerId: report.computerId,
        })
      if (computer.deletedAt !== null)
        throw new RpcError('ComputerDeleted', 'Computer is deleted', {
          computerId: report.computerId,
        })
      if (computer.instanceId !== report.instanceId)
        throw new RpcError('DaemonInstanceSuperseded', 'Daemon instance is no longer current')

      const at = Date.now()
      if (report.reportSeq <= computer.lastReportSeq) {
        await tx
          .update(computers)
          .set({ lastSeenAt: at })
          .where(eq(computers.id, report.computerId))
        return []
      }

      const found = new Set(report.sessions.map((item) => item.sessionId))
      if (found.size !== report.sessions.length)
        throw new RpcError('InvalidDaemonResponse', 'Daemon status inventory contains duplicates')
      const center = await tx
        .select({
          id: sessions.id,
          desiredState: sessions.desiredState,
          lastStatus: sessions.lastStatus,
        })
        .from(sessions)
        .where(eq(sessions.computerId, report.computerId))
      if (report.sessions.some((item) => !center.some((row) => row.id === item.sessionId)))
        throw new RpcError(
          'InvalidDaemonResponse',
          'Daemon status inventory contains foreign Session',
        )

      const nextStatus = new Map(report.sessions.map((item) => [item.sessionId, item.lastStatus]))
      for (const row of center) {
        if (nextStatus.has(row.id)) continue
        if (row.desiredState === 'active' && row.lastStatus === 'failed') continue
        nextStatus.set(row.id, row.desiredState === 'ended' ? 'ended' : 'not_running')
      }

      const changed: Array<Record<string, unknown>> = []
      for (const row of center) {
        const status = nextStatus.get(row.id)
        if (!status || status === row.lastStatus) continue
        const [session] = await tx
          .update(sessions)
          .set({ lastStatus: status, lastStatusAt: at, updatedAt: at })
          .where(eq(sessions.id, row.id))
          .returning()
        if (session) changed.push(session)
      }
      await tx
        .update(computers)
        .set({ lastReportSeq: report.reportSeq, lastSeenAt: at, updatedAt: at })
        .where(eq(computers.id, report.computerId))
      return changed
    })
    for (const session of updated) this.publish({ type: 'session.updated', session })
  }
}
