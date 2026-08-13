import type Database from 'better-sqlite3'
import { stamp } from './business-shared.js'

export type Author = {
  type: 'human' | 'agent' | 'system'
  id: string | null
  taskId: string | null
}
export function appendEvent(
  db: Database.Database,
  input: {
    taskId: string
    type: string
    payload: Record<string, unknown>
    author?: Author
    at?: number
  },
) {
  const author = input.author ?? { type: 'human' as const, id: null, taskId: null }
  const at = input.at ?? stamp()
  const result = db
    .prepare(
      'INSERT INTO task_events(task_id,type,author_id,author_type,author_task_id,created_at,payload) VALUES(?,?,?,?,?,?,?)',
    )
    .run(
      input.taskId,
      input.type,
      author.id,
      author.type,
      author.taskId,
      at,
      JSON.stringify(input.payload),
    )
  const eventId = Number(result.lastInsertRowid)
  const closesActivity =
    input.type === 'task_closed' ||
    (input.type === 'workflow_action' && input.payload.new_stage === 'done')
  const recordsActivity =
    input.author?.type !== 'system' &&
    ['comment', 'workflow_action', 'agents_updated', 'task_closed', 'task_reopened'].includes(
      input.type,
    )
  db.prepare(
    `UPDATE tasks SET last_event_id=?,updated_at=?,auto_follow_up_last_activity_at=CASE
      WHEN ? THEN NULL
      WHEN ? AND auto_follow_up_enabled=1 THEN ?
      ELSE auto_follow_up_last_activity_at END WHERE id=?`,
  ).run(eventId, at, closesActivity ? 1 : 0, recordsActivity ? 1 : 0, at, input.taskId)
  return eventId
}
