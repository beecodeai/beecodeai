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
      'INSERT INTO taskEvents(taskId,type,authorId,authorType,authorTaskId,createdAt,payload) VALUES(?,?,?,?,?,?,?)',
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
    `UPDATE tasks SET lastEventId=?,updatedAt=?,autoFollowUpLastActivityAt=CASE
      WHEN ? THEN NULL
      WHEN ? AND autoFollowUpEnabled=1 THEN ?
      ELSE autoFollowUpLastActivityAt END WHERE id=?`,
  ).run(eventId, at, closesActivity ? 1 : 0, recordsActivity ? 1 : 0, at, input.taskId)
  return eventId
}
