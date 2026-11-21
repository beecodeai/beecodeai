import { eq } from 'drizzle-orm'
import { type CommittedChangePublisher, recordSessionChange } from './committed-changes.js'
import type { ServerOrm } from './db/database.js'
import { computers, sessions } from './db/schema.js'
import { RpcError } from './rpc.js'

type Status =
  | 'not_running'
  | 'preparing'
  | 'idle'
  | 'turn_running'
  | 'turn_error'
  | 'background_running'
  | 'ended'
  | 'failed'

export interface ComputerStatusReport {
  computerId: number
  instanceId: string
  reportSeq: number
  sessions: Array<{ sessionId: number; lastStatus: Status }>
}

export class StatusProjector {
  constructor(
    private readonly db: ServerOrm,
    private readonly committedChanges: CommittedChangePublisher,
    private readonly noteEvidence: (computerId: number, at: number) => void = () => undefined,
  ) {}

  async applyReport(report: ComputerStatusReport): Promise<void> {
    const result = await this.committedChanges.transaction(this.db, async (tx, changes) => {
      const [computer] = await tx
        .select()
        .from(computers)
        .where(eq(computers.id, report.computerId))
        .for('update')
      if (!computer)
        throw new RpcError('ComputerNotFound', '电脑不存在', {
          computerId: report.computerId,
        })
      if (computer.deletedAt !== null)
        throw new RpcError('ComputerDeleted', '电脑已删除', {
          computerId: report.computerId,
        })
      if (computer.instanceId !== report.instanceId)
        throw new RpcError('DaemonInstanceSuperseded', 'Daemon 实例已不是当前实例')

      const at = Date.now()
      if (report.reportSeq <= computer.lastReportSeq) {
        await tx
          .update(computers)
          .set({ lastSeenAt: at })
          .where(eq(computers.id, report.computerId))
        return { at }
      }

      const found = new Set(report.sessions.map((item) => item.sessionId))
      if (found.size !== report.sessions.length)
        throw new RpcError('InvalidDaemonResponse', 'Daemon 上报的状态清单包含重复项')
      const center = await tx
        .select({
          id: sessions.id,
          desiredState: sessions.desiredState,
          lastStatus: sessions.lastStatus,
        })
        .from(sessions)
        .where(eq(sessions.computerId, report.computerId))
      if (report.sessions.some((item) => !center.some((row) => row.id === item.sessionId)))
        throw new RpcError('InvalidDaemonResponse', 'Daemon 上报的状态清单包含不属于该电脑的对话')

      const nextStatus = new Map(report.sessions.map((item) => [item.sessionId, item.lastStatus]))
      for (const row of center) {
        if (nextStatus.has(row.id)) continue
        if (row.desiredState === 'ended') {
          nextStatus.set(row.id, 'ended')
          continue
        }
        // 当前实例心跳缺席且中心认为仍在途：旧 Runtime 已不存在，收口为 failed。
        // 后台任务也随 Daemon 中断，按在途处理；其余（idle/failed/turn_error/ended/null）保留中心已确认状态。
        if (
          row.lastStatus === 'preparing' ||
          row.lastStatus === 'turn_running' ||
          row.lastStatus === 'background_running'
        ) {
          nextStatus.set(row.id, 'failed')
        }
      }

      for (const row of center) {
        const status = nextStatus.get(row.id)
        if (!status || status === row.lastStatus) continue
        const [session] = await tx
          .update(sessions)
          .set({ lastStatus: status, lastStatusAt: at, updatedAt: at })
          .where(eq(sessions.id, row.id))
          .returning()
        if (session) recordSessionChange(changes, 'updated', session)
      }
      await tx
        .update(computers)
        .set({ lastReportSeq: report.reportSeq, lastSeenAt: at })
        .where(eq(computers.id, report.computerId))
      return { at }
    })
    this.noteEvidence(report.computerId, result.at)
  }
}
