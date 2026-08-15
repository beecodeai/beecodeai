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
  permanent = false,
): string | null {
  let nextId: string | null = null
  db.transaction(() => {
    const task = db.prepare('SELECT * FROM tasks WHERE id=?').get(taskId) as
      | Record<string, unknown>
      | undefined
    if (!task) throw new Error('TaskNotFound')
    if (task.status !== 'open') return
    db.prepare("UPDATE tasks SET status='closed',closedAt=?,updatedAt=? WHERE id=?").run(
      at,
      at,
      taskId,
    )
    appendEvent(db, { taskId, type: 'task_closed', payload: {}, author, at })
    planSessionTarget(db, taskId, at, { endReason: 'task_lifecycle' })
    if (!task.isRecurring) return
    if (permanent) {
      db.prepare('UPDATE tasks SET isRecurring=0,nextRunAt=NULL,updatedAt=? WHERE id=?').run(
        at,
        taskId,
      )
      return
    }
    nextId = uuid('task')
    const num = (
      db
        .prepare('SELECT COALESCE(MAX(num),0)+1 AS n FROM tasks WHERE repoId=?')
        .get(task.repoId) as { n: number }
    ).n
    db.prepare(`INSERT INTO tasks(id,num,repoId,title,description,status,agentIds,pausedAgentIds,relatedIds,createdAt,updatedAt,isRecurring,recurrenceRule,dtstart,recurringAgentIds,nextRunAt,credentialIds,referencedRepoIds)
      VALUES(?,?,?,?,?,'open','[]','[]',?,?,?,?,?,?,?,?,'[]','[]')`).run(
      nextId,
      num,
      task.repoId,
      task.title,
      task.description,
      JSON.stringify([taskId]),
      at,
      at,
      1,
      task.recurrenceRule,
      task.dtstart,
      task.recurringAgentIds,
      task.nextRunAt,
    )
    appendEvent(db, {
      taskId: nextId,
      type: 'task_created',
      payload: { title: task.title, repoId: task.repoId },
      author: { type: 'system', id: null, taskId: null },
      at: at + 1,
    })
    const currentLinks = stringArray(task.relatedIds)
    if (!currentLinks.includes(nextId)) currentLinks.push(nextId)
    db.prepare('UPDATE tasks SET relatedIds=?,updatedAt=? WHERE id=?').run(
      JSON.stringify(currentLinks),
      at + 2,
      taskId,
    )
    appendEvent(db, {
      taskId,
      type: 'tasks_linked',
      payload: { relatedTaskId: nextId },
      author: { type: 'system', id: null, taskId: null },
      at: at + 2,
    })
    appendEvent(db, {
      taskId: nextId,
      type: 'tasks_linked',
      payload: { relatedTaskId: taskId },
      author: { type: 'system', id: null, taskId: null },
      at: at + 3,
    })
  })()
  return nextId
}
