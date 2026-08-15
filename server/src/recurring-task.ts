import type Database from 'better-sqlite3'
import rrule from 'rrule'
import { uuid } from './business-shared.js'
import { RpcError } from './rpc.js'
import { planSessionTarget } from './session-planner.js'
import { planAgentChanges } from './task-agent-changes.js'
import type { Author } from './task-events.js'
import { recordTaskEvent } from './task-events.js'

const { RRule } = rrule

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
    recordTaskEvent(db, { taskId, type: 'task_closed', author, at })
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
    recordTaskEvent(db, {
      taskId: nextId,
      type: 'task_created',
      author: { type: 'system', id: null, taskId: null },
      at: at + 1,
    })
    recordTaskEvent(db, {
      taskId,
      type: 'tasks_linked',
      relatedTaskId: nextId,
      author: { type: 'system', id: null, taskId: null },
      at: at + 2,
    })
    recordTaskEvent(db, {
      taskId: nextId,
      type: 'tasks_linked',
      relatedTaskId: taskId,
      author: { type: 'system', id: null, taskId: null },
      at: at + 3,
    })
  })()
  return nextId
}

export function triggerRecurringTask(
  db: Database.Database,
  taskId: string,
  at: number,
  author: Author,
): boolean {
  const task = db.prepare('SELECT * FROM tasks WHERE id=?').get(taskId) as
    | Record<string, unknown>
    | undefined
  if (!task) throw new RpcError('ObjectNotFound', 'Task not found')
  if (!task.isRecurring) throw new RpcError('InvalidParams', 'Task is not recurring')
  if (task.status !== 'open') throw new RpcError('InvalidParams', 'Task is closed')

  const recurringAgentIds = JSON.parse(String(task.recurringAgentIds)) as string[]
  if (recurringAgentIds.length === 0) throw new Error('RecurringAgentsRequired')
  if (!task.recurrenceRule || task.dtstart === null)
    throw new Error('InvalidRecurringConfiguration')

  const rule = new RRule({
    ...RRule.parseString(String(task.recurrenceRule)),
    dtstart: new Date(Number(task.dtstart)),
  })
  const nextRunAt = rule.after(new Date(at), false)?.getTime() ?? null
  const busy = Boolean(
    db
      .prepare(
        "SELECT 1 FROM sessions WHERE taskId=? AND desiredState='active' AND lastStatus IN ('preparing','turn_running') LIMIT 1",
      )
      .get(taskId),
  )
  if (busy) {
    db.prepare('UPDATE tasks SET nextRunAt=?,updatedAt=? WHERE id=?').run(nextRunAt, at, taskId)
    return false
  }

  const activeAgentIds = JSON.parse(String(task.agentIds)) as string[]
  const pausedAgentIds = JSON.parse(String(task.pausedAgentIds)) as string[]
  const planned = planAgentChanges(
    {
      agentIds: activeAgentIds,
      pausedAgentIds,
      executorAgentId: task.executorAgentId === null ? null : String(task.executorAgentId),
      reviewerAgentId: task.reviewerAgentId === null ? null : String(task.reviewerAgentId),
    },
    recurringAgentIds.map((agentId) =>
      pausedAgentIds.includes(agentId)
        ? ({ action: 'resume_agent', agentId } as const)
        : ({ action: 'assign_agent', agentId } as const),
    ),
  )
  db.prepare('UPDATE tasks SET nextRunAt=? WHERE id=?').run(nextRunAt, taskId)
  recordTaskEvent(db, { taskId, type: 'task_triggered', author, at })
  if (planned.changes.length > 0)
    recordTaskEvent(db, {
      taskId,
      type: 'agents_updated',
      author,
      changes: planned.changes,
      task: planned.task,
      at: at + 1,
    })
  planSessionTarget(db, taskId, at)
  return true
}
