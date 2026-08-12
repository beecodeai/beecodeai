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
  db.prepare('UPDATE tasks SET last_event_id=?,updated_at=? WHERE id=?').run(
    eventId,
    at,
    input.taskId,
  )
  return eventId
}
