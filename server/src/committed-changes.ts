import type Database from 'better-sqlite3'
import { taskRow } from './business-shared.js'
import type { GlobalEventPublisher } from './global-events.js'
import type { TaskEventPublisher } from './task-event-publisher.js'

type Rows = Map<string, Record<string, unknown>>
export type ChangeSnapshot = { tasks: Rows; sessions: Rows; maxEventId: number }

function rows(db: Database.Database, table: 'tasks' | 'sessions'): Rows {
  return new Map(
    (db.prepare(`SELECT * FROM ${table}`).all() as Record<string, unknown>[]).map((row) => [
      String(row.id),
      row,
    ]),
  )
}
function changed(before: Record<string, unknown> | undefined, after: Record<string, unknown>) {
  return !before || JSON.stringify(before) !== JSON.stringify(after)
}
export class CommittedChangePublisher {
  private publishedThrough: number
  constructor(
    private readonly db: Database.Database,
    private readonly globalEvents: GlobalEventPublisher,
    private readonly taskEvents: TaskEventPublisher,
  ) {
    this.publishedThrough = this.maxEventId()
  }
  capture(): ChangeSnapshot {
    const maxEventId = this.maxEventId()
    return { tasks: rows(this.db, 'tasks'), sessions: rows(this.db, 'sessions'), maxEventId }
  }
  publish(before: ChangeSnapshot, publishProjections = true): void {
    if (publishProjections) {
      for (const [id, task] of rows(this.db, 'tasks'))
        if (changed(before.tasks.get(id), task))
          this.globalEvents.publish({
            type: before.tasks.has(id) ? 'task.updated' : 'task.created',
            task: taskRow(task),
          })
      for (const [id, session] of rows(this.db, 'sessions'))
        if (changed(before.sessions.get(id), session))
          this.globalEvents.publish({
            type: before.sessions.has(id) ? 'session.updated' : 'session.created',
            session,
          })
    }
    const events = this.db
      .prepare('SELECT * FROM task_events WHERE id>? ORDER BY id')
      .all(Math.max(before.maxEventId, this.publishedThrough)) as Record<string, unknown>[]
    for (const event of events) {
      this.taskEvents.publish({ ...event, id: Number(event.id), task_id: String(event.task_id) })
      this.publishedThrough = Number(event.id)
    }
  }
  private maxEventId(): number {
    return (
      this.db.prepare('SELECT COALESCE(MAX(id),0) AS id FROM task_events').get() as { id: number }
    ).id
  }
}
