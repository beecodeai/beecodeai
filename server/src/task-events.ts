import type Database from 'better-sqlite3'
import { numberArray, stamp, stringArray } from './business-shared.js'
import { extractMentions } from './markdown-mentions.js'
import type { AppliedTaskAgentChange, TaskAgentSnapshot } from './task-agent-changes.js'

export type Author =
  | { type: 'human' | 'system'; id: null; taskId: null }
  | { type: 'agent'; id: string; taskId: number }

type Base = { taskId: number; at?: number }
export type TaskEventInput =
  | (Base & { type: 'task_created'; author: Author })
  | (Base & {
      type: 'agents_updated'
      author: Author
      changes: AppliedTaskAgentChange[]
      task: TaskAgentSnapshot
    })
  | (Base & { type: 'task_closed' | 'task_reopened' | 'task_triggered'; author: Author })
  | (Base & { type: 'comment'; author: Author; content: string })
  | (Base & { type: 'auto_follow_up' | 'pull_request_merged'; content: string })
  | (Base & { type: 'tasks_linked'; author: Author; relatedTaskId: number })
  | (Base & {
      type: 'workflow_action'
      author: Author
      content: string
      workflowAction: string
      oldStage: string
      newStage: string
    })

const systemAuthor: Author = { type: 'system', id: null, taskId: null }

export function taskEventAuthor(row: Record<string, unknown>): Author {
  const authorType = String(row.authorType)
  if (authorType === 'agent') {
    if (
      typeof row.authorId !== 'string' ||
      row.authorId.length === 0 ||
      !Number.isInteger(row.authorTaskId) ||
      Number(row.authorTaskId) <= 0
    )
      throw new Error('Invalid agent event author')
    return { type: 'agent', id: row.authorId, taskId: Number(row.authorTaskId) }
  }
  if (authorType === 'human' || authorType === 'system') {
    if (row.authorId !== null || row.authorTaskId !== null)
      throw new Error(`Invalid ${authorType} event author`)
    return { type: authorType, id: null, taskId: null }
  }
  throw new Error(`Unknown task event author type: ${authorType}`)
}

export function recordTaskEvent(db: Database.Database, input: TaskEventInput): number {
  const author: Author =
    input.type === 'auto_follow_up' || input.type === 'pull_request_merged'
      ? systemAuthor
      : 'author' in input
        ? input.author
        : systemAuthor
  const at = input.at ?? stamp()
  const content = 'content' in input ? input.content : null
  const agentChanges = input.type === 'agents_updated' ? JSON.stringify(input.changes) : null
  const relatedTaskId = input.type === 'tasks_linked' ? input.relatedTaskId : null
  const workflowAction = input.type === 'workflow_action' ? input.workflowAction : null
  const oldStage = input.type === 'workflow_action' ? input.oldStage : null
  const newStage = input.type === 'workflow_action' ? input.newStage : null
  const result = db
    .prepare(
      `INSERT INTO taskEvents(taskId,type,authorId,authorType,authorTaskId,createdAt,content,agentChanges,relatedTaskId,workflowAction,oldStage,newStage)
       VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`,
    )
    .run(
      input.taskId,
      input.type,
      author.id,
      author.type,
      author.taskId,
      at,
      content,
      agentChanges,
      relatedTaskId,
      workflowAction,
      oldStage,
      newStage,
    )
  const eventId = Number(result.lastInsertRowid)
  const updates: string[] = ['lastEventId=?', 'updatedAt=?']
  const values: unknown[] = [eventId, at]

  if (input.type === 'agents_updated') {
    updates.push('agentIds=?', 'pausedAgentIds=?', 'executorAgentId=?', 'reviewerAgentId=?')
    values.push(
      JSON.stringify(input.task.agentIds),
      JSON.stringify(input.task.pausedAgentIds),
      input.task.executorAgentId,
      input.task.reviewerAgentId,
    )
  } else if (input.type === 'task_closed') {
    updates.push("status='closed'", 'closedAt=?', 'privilegedMode=0')
    values.push(at)
  } else if (input.type === 'task_reopened') {
    updates.push("status='open'", 'closedAt=NULL', 'privilegedMode=0')
  } else if (input.type === 'tasks_linked') {
    const row = db.prepare('SELECT relatedIds FROM tasks WHERE id=?').get(input.taskId) as
      | { relatedIds: string }
      | undefined
    if (!row) throw new Error(`Task not found: ${input.taskId}`)
    const relatedIds = numberArray(row.relatedIds)
    if (!relatedIds.includes(input.relatedTaskId)) relatedIds.push(input.relatedTaskId)
    updates.push('relatedIds=?')
    values.push(JSON.stringify(relatedIds))
  } else if (input.type === 'workflow_action') {
    updates.push('workflowStage=?')
    values.push(input.newStage)
    if (input.workflowAction === 'enter-privileged') updates.push('privilegedMode=1')
    else if (input.workflowAction === 'exit-privileged' || input.newStage === 'done')
      updates.push('privilegedMode=0')
  } else if (input.type === 'task_triggered') {
    updates.push('lastTriggeredAt=?')
    values.push(at)
  }

  if ((input.type === 'comment' || input.type === 'workflow_action') && input.content) {
    const mentions = extractMentions(input.content)
    const row = db
      .prepare('SELECT credentialIds,referencedRepoIds FROM tasks WHERE id=?')
      .get(input.taskId) as { credentialIds: string; referencedRepoIds: string } | undefined
    if (!row) throw new Error(`Task not found: ${input.taskId}`)
    updates.push('credentialIds=?', 'referencedRepoIds=?')
    values.push(
      JSON.stringify([...new Set([...stringArray(row.credentialIds), ...mentions.credentialIds])]),
      JSON.stringify([...new Set([...stringArray(row.referencedRepoIds), ...mentions.repoIds])]),
    )
  }

  const closesActivity =
    input.type === 'task_closed' || (input.type === 'workflow_action' && input.newStage === 'done')
  const recordsActivity =
    input.type === 'auto_follow_up' ||
    (author.type !== 'system' &&
      ['comment', 'workflow_action', 'agents_updated', 'task_closed', 'task_reopened'].includes(
        input.type,
      ))
  if (closesActivity) updates.push('autoFollowUpLastActivityAt=NULL')
  else if (recordsActivity) {
    updates.push(
      'autoFollowUpLastActivityAt=CASE WHEN autoFollowUpEnabled=1 THEN ? ELSE autoFollowUpLastActivityAt END',
    )
    values.push(at)
  }

  values.push(input.taskId)
  const changed = db.prepare(`UPDATE tasks SET ${updates.join(',')} WHERE id=?`).run(...values)
  if (changed.changes !== 1) throw new Error(`Task not found: ${input.taskId}`)
  return eventId
}

const eventTypes = new Set([
  'task_created',
  'agents_updated',
  'task_closed',
  'task_reopened',
  'comment',
  'auto_follow_up',
  'pull_request_merged',
  'tasks_linked',
  'workflow_action',
  'task_triggered',
])
export function taskEventRow(row: Record<string, unknown>): Record<string, unknown> {
  const type = String(row.type)
  if (!eventTypes.has(type)) throw new Error(`Unknown task event type: ${type}`)
  const author = taskEventAuthor(row)
  return {
    id: Number(row.id),
    taskId: Number(row.taskId),
    type,
    authorId: author.id,
    authorType: author.type,
    authorTaskId: author.taskId,
    createdAt: Number(row.createdAt),
    ...(row.content === null ? {} : { content: String(row.content) }),
    ...(row.agentChanges === null
      ? {}
      : { changes: JSON.parse(String(row.agentChanges)) as unknown[] }),
    ...(row.relatedTaskId === null ? {} : { relatedTaskId: String(row.relatedTaskId) }),
    ...(row.workflowAction === null ? {} : { workflowAction: String(row.workflowAction) }),
    ...(row.oldStage === null ? {} : { oldStage: String(row.oldStage) }),
    ...(row.newStage === null ? {} : { newStage: String(row.newStage) }),
  }
}
