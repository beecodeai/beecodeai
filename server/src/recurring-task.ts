import type Database from 'better-sqlite3'
import { stringArray, uuid } from './business-shared.js'
import { planSessionTarget } from './session-planner.js'
import type { Author } from './task-events.js'
import { appendEvent } from './task-events.js'

export function closeTaskAndChainRecurring(
  db: Database.Database,
  taskId: string,
  at: number,
  author: Author,
): string | null {
  let nextId: string | null = null
  db.transaction(() => {
    const task = db.prepare('SELECT * FROM tasks WHERE id=?').get(taskId) as
      | Record<string, unknown>
      | undefined
    if (!task) throw new Error('TaskNotFound')
    if (task.status !== 'open') return
    db.prepare("UPDATE tasks SET status='closed',closed_at=?,updated_at=? WHERE id=?").run(
      at,
      at,
      taskId,
    )
    appendEvent(db, { taskId, type: 'task_closed', payload: {}, author, at })
    planSessionTarget(db, taskId, at, { endReason: 'task_lifecycle' })
    if (!task.is_recurring) return
    nextId = uuid('task')
    const num = (
      db
        .prepare('SELECT COALESCE(MAX(num),0)+1 AS n FROM tasks WHERE repo_id=?')
        .get(task.repo_id) as { n: number }
    ).n
    db.prepare(`INSERT INTO tasks(id,num,repo_id,title,description,status,agent_ids,paused_agent_ids,related_ids,created_at,updated_at,is_recurring,recurrence_rule,dtstart,recurring_agent_ids,next_run_at,credential_ids,referenced_repo_ids)
      VALUES(?,?,?,?,?,'open','[]','[]',?,?,?,?,?,?,?,?,'[]','[]')`).run(
      nextId,
      num,
      task.repo_id,
      task.title,
      task.description,
      JSON.stringify([taskId]),
      at,
      at,
      1,
      task.recurrence_rule,
      task.dtstart,
      task.recurring_agent_ids,
      task.next_run_at,
    )
    appendEvent(db, {
      taskId: nextId,
      type: 'task_created',
      payload: { title: task.title, repo_id: task.repo_id },
      author: { type: 'system', id: null, taskId: null },
      at: at + 1,
    })
    const currentLinks = stringArray(task.related_ids)
    if (!currentLinks.includes(nextId)) currentLinks.push(nextId)
    db.prepare('UPDATE tasks SET related_ids=?,updated_at=? WHERE id=?').run(
      JSON.stringify(currentLinks),
      at + 2,
      taskId,
    )
    appendEvent(db, {
      taskId,
      type: 'tasks_linked',
      payload: { related_task_id: nextId },
      author: { type: 'system', id: null, taskId: null },
      at: at + 2,
    })
    appendEvent(db, {
      taskId: nextId,
      type: 'tasks_linked',
      payload: { related_task_id: taskId },
      author: { type: 'system', id: null, taskId: null },
      at: at + 3,
    })
  })()
  return nextId
}
