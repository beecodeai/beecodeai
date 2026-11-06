import type { ServerOrm } from './db/database.js'
import type { GlobalEventPublisher } from './global-events.js'
import type { PublishedTaskEvent, TaskEventPublisher } from './task-event-publisher.js'
import type { TaskTransaction } from './task-events.js'

export type ProjectionChange = {
  kind: 'created' | 'updated'
  row: Record<string, unknown>
}

export interface CommittedChangeSet {
  readonly tasks: Map<number, ProjectionChange>
  readonly sessions: Map<number, ProjectionChange>
  readonly taskEvents: PublishedTaskEvent[]
}

export function createCommittedChangeSet(): CommittedChangeSet {
  return { tasks: new Map(), sessions: new Map(), taskEvents: [] }
}

function recordProjection(
  projections: Map<number, ProjectionChange>,
  id: number,
  kind: ProjectionChange['kind'],
  row: Record<string, unknown>,
): void {
  const previous = projections.get(id)
  projections.set(id, {
    kind: previous?.kind === 'created' ? 'created' : kind,
    row,
  })
}

export function recordTaskChange(
  changes: CommittedChangeSet,
  kind: ProjectionChange['kind'],
  row: Record<string, unknown>,
): void {
  recordProjection(changes.tasks, Number(row.id), kind, row)
}

export function recordSessionChange(
  changes: CommittedChangeSet,
  kind: ProjectionChange['kind'],
  row: Record<string, unknown>,
): void {
  recordProjection(changes.sessions, Number(row.id), kind, row)
}

export function recordTaskEventChange(
  changes: CommittedChangeSet,
  event: PublishedTaskEvent,
): void {
  changes.taskEvents.push(event)
}

/**
 * 归属必须能解析成主键级别的正整数。写入口由 NOT NULL 列保证（写入残缺会当场失败），
 * 这里只做最后一道防线：解析不出合法 id 就不投递这条提示并记一条 warn。
 * 抛错是不合适的——事务此时已经提交，让调用方失败只会把「提示发不出去」伪装成「业务失败」。
 */
function scopeId(value: unknown): number | null {
  const id = Number(value)
  return Number.isSafeInteger(id) && id > 0 ? id : null
}

/** 归属缺失（理论不可达）时只丢这条提示并留痕，不影响已提交的业务结果。 */
function skipScope(row: Record<string, unknown>, kind: 'task' | 'session'): void {
  console.warn('[committed-changes] skip global event without scope', {
    kind,
    id: row.id,
    teamId: row.teamId,
    repoId: row.repoId,
    ownerUserId: row.ownerUserId,
  })
}

export class CommittedChangePublisher {
  constructor(
    private readonly globalEvents: GlobalEventPublisher,
    private readonly taskEventPublisher: TaskEventPublisher,
  ) {}

  async transaction<T>(
    orm: ServerOrm,
    action: (tx: TaskTransaction, changes: CommittedChangeSet) => Promise<T>,
  ): Promise<T> {
    const committed = await orm.transaction(async (tx) => {
      const changes = createCommittedChangeSet()
      const value = await action(tx, changes)
      return { changes, value }
    })
    this.publish(committed.changes)
    return committed.value
  }

  publish(changes: CommittedChangeSet): void {
    for (const change of changes.tasks.values()) {
      const teamId = scopeId(change.row.teamId)
      const repoId = scopeId(change.row.repoId)
      if (teamId === null || repoId === null) {
        skipScope(change.row, 'task')
        continue
      }
      this.globalEvents.publish({
        type: `task.${change.kind}`,
        taskId: Number(change.row.id),
        teamId,
        repoId,
      })
    }
    for (const change of changes.sessions.values()) {
      const teamId = scopeId(change.row.teamId)
      const ownerUserId = scopeId(change.row.ownerUserId)
      const repoId = scopeId(change.row.repoId)
      if (teamId === null || ownerUserId === null || repoId === null) {
        skipScope(change.row, 'session')
        continue
      }
      this.globalEvents.publish({
        type: `session.${change.kind}`,
        sessionId: Number(change.row.id),
        taskId: Number(change.row.taskId),
        teamId,
        ownerUserId,
        repoId,
      })
    }
    for (const event of changes.taskEvents) this.taskEventPublisher.publish(event)
  }
}
