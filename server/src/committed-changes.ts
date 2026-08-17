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

export class CommittedChangePublisher {
  constructor(
    private readonly globalEvents: GlobalEventPublisher,
    private readonly taskEventPublisher: TaskEventPublisher,
  ) {}

  async transaction<T>(
    orm: ServerOrm,
    action: (tx: TaskTransaction, changes: CommittedChangeSet) => Promise<T>,
    publishProjections = true,
  ): Promise<T> {
    const committed = await orm.transaction(async (tx) => {
      const changes = createCommittedChangeSet()
      const value = await action(tx, changes)
      return { changes, value }
    })
    this.publish(committed.changes, publishProjections)
    return committed.value
  }

  publish(changes: CommittedChangeSet, publishProjections = true): void {
    if (publishProjections) {
      for (const change of changes.tasks.values())
        this.globalEvents.publish({ type: `task.${change.kind}`, task: change.row })
      for (const change of changes.sessions.values())
        this.globalEvents.publish({ type: `session.${change.kind}`, session: change.row })
    }
    for (const event of changes.taskEvents) this.taskEventPublisher.publish(event)
  }
}
