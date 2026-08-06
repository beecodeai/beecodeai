/**
 * Task Event Query — 事件查询函数 + DB 行转换
 *
 * 包含：listTaskEvents、listCommentEvents、getFirstTaskEventId
 * 以及 TaskEventDbRow 类型和 toTaskEventResponse 转换函数。
 */
import { and, asc, eq, gt, isNotNull, min, or } from 'drizzle-orm'
import type { DrizzleDb } from '../db/database'
import { getDatabase } from '../db/database'
import { taskEvents, tasks } from '../db/schema'
import type { PullRequestLink } from '../schemas/pull-request'
import type { TaskEvent } from '../schemas/task-events'
import { enrichTaskEventsForWire } from '../services/pull-request-link-enrichment'
import { isWorkflowAction, isWorkflowStage } from '../services/task-workflow'

/**
 * 获取 Task 的事件列表
 *
 * task_created 事件的 repo_id 字段不在 task_events 表里持久化（不可变字段），
 * 这里从 tasks 表查一次回填到事件对象上。
 */
export function listTaskEvents(taskId: string, afterId?: number): TaskEvent[] {
  const db = getDatabase()
  const conditions = [eq(taskEvents.taskId, taskId)]
  if (afterId != null) {
    conditions.push(gt(taskEvents.id, afterId))
  }
  const events = db
    .select()
    .from(taskEvents)
    .where(and(...conditions))
    .orderBy(asc(taskEvents.id))
    .all()

  // 查 task 拿 repo_id（task_created 事件需要回填）
  const task = db.select().from(tasks).where(eq(tasks.id, taskId)).get()
  const repoId = task?.repoId ?? ''

  return events
    .filter((row) => row.type !== 'title_changed') // 历史 title_changed 不再展示
    .map((row) => toTaskEventResponse(row, repoId))
}

/** Mobile wire projection. Keeps storage/session callers on raw TaskEvents. */
export async function listTaskEventsForWire(
  taskId: string,
  afterId?: number,
): Promise<TaskEvent[]> {
  return enrichTaskEventsForWire(listTaskEvents(taskId, afterId))
}

/**
 * 获取 Task 的 Comment 事件列表（从 task_events 表查询）
 *
 * 返回 CommentRow 格式的数据，用于替代已删除的 comments 表。
 */
export function listCommentEvents(
  db: DrizzleDb,
  taskId: string,
  afterId?: number,
): Array<{
  id: number
  repo_id: string
  task_id: string
  author_id: string | null
  author_type: 'agent' | 'human' | 'system'
  content: string
  created_at: number
}> {
  // 包含普通评论、带 content 的 legacy stage_changed，以及 Workflow 评论。
  const conditions = [
    eq(taskEvents.taskId, taskId),
    or(
      eq(taskEvents.type, 'comment'),
      and(eq(taskEvents.type, 'stage_changed'), isNotNull(taskEvents.content)),
      eq(taskEvents.type, 'workflow_action'),
    ),
  ]
  if (afterId != null) {
    conditions.push(gt(taskEvents.id, afterId))
  }
  const events = db
    .select()
    .from(taskEvents)
    .where(and(...conditions))
    .orderBy(asc(taskEvents.id))
    .all()

  // 获取 task 信息以获取 repo_id
  const task = db.select().from(tasks).where(eq(tasks.id, taskId)).get()
  const repoId = task?.repoId ?? ''

  return events.map((event) => ({
    id: event.id,
    repo_id: repoId,
    task_id: event.taskId,
    author_id: event.authorId,
    author_type:
      event.authorType === 'agent' || event.authorType === 'system' ? event.authorType : 'human',
    content: event.content ?? '',
    created_at: event.createdAt,
  }))
}

/** Comment-list wire projection, including derived PR links. */
export async function listCommentEventsForWire(
  db: DrizzleDb,
  taskId: string,
  afterId?: number,
): Promise<
  Array<{
    id: number
    repo_id: string
    task_id: string
    author_id: string | null
    author_type: 'agent' | 'human' | 'system'
    content: string
    created_at: number
    pull_request_links: PullRequestLink[]
  }>
> {
  const comments = listCommentEvents(db, taskId, afterId)
  const linksByContent = await Promise.all(
    comments.map(async (comment) => {
      const [event] = await enrichTaskEventsForWire([
        {
          id: comment.id,
          task_id: comment.task_id,
          type: 'comment',
          author_id: comment.author_id,
          author_type: comment.author_type,
          author_task_id: null,
          created_at: comment.created_at,
          content: comment.content,
        },
      ])
      return event.type === 'comment' ? (event.pull_request_links ?? []) : []
    }),
  )
  return comments.map((comment, index) => ({
    ...comment,
    pull_request_links: linksByContent[index],
  }))
}

/**
 * 获取 task_events 表中该 task 的最小 id。
 * 用于 subscribe-task 的 firstAvailableEventId 字段。
 * 没有事件时返回 0。
 */
export function getFirstTaskEventId(db: DrizzleDb, taskId: string): number {
  const result = db
    .select({ minId: min(taskEvents.id) })
    .from(taskEvents)
    .where(eq(taskEvents.taskId, taskId))
    .get()
  return result?.minId ?? 0
}

export interface TaskEventDbRow {
  id: number
  taskId: string
  type: string
  authorId: string | null
  authorType: string
  authorTaskId: string | null
  createdAt: number
  content: string | null
  oldTitle: string | null
  newTitle: string | null
  agentsAdded: string | null
  agentsPaused: string | null
  agentsRemoved: string | null
  changesJson: string | null
  relatedTaskId: string | null
  oldStage: string | null
  newStage: string | null
  workflowAction: string | null
}

/**
 * 将数据库行转换为事件响应
 *
 * @param taskRepoId task 的 repo_id（不可变字段，从 tasks 表查回填给 task_created 事件）
 */
export function toTaskEventResponse(row: TaskEventDbRow, taskRepoId: string): TaskEvent {
  // 校验 author_type 是已知值，否则降级为 'system'（兼容历史脏数据）
  const knownAuthorTypes = new Set(['human', 'agent', 'system'])
  const authorType: TaskEvent['author_type'] = knownAuthorTypes.has(row.authorType)
    ? (row.authorType as TaskEvent['author_type'])
    : 'system'

  const base = {
    id: row.id,
    task_id: row.taskId,
    author_id: row.authorId,
    author_type: authorType,
    author_task_id: row.authorTaskId ?? null,
    created_at: row.createdAt,
  }

  if (row.type === 'task_created') {
    return {
      ...base,
      type: 'task_created',
      title: row.newTitle ?? '',
      repo_id: taskRepoId,
    }
  }

  if (row.type === 'agents_updated') {
    if (row.changesJson) {
      return {
        ...base,
        type: 'agents_updated',
        changes: JSON.parse(row.changesJson),
      }
    }
    return {
      ...base,
      type: 'agents_updated',
      added: row.agentsAdded ? JSON.parse(row.agentsAdded) : [],
      paused: row.agentsPaused ? JSON.parse(row.agentsPaused) : [],
      removed: row.agentsRemoved ? JSON.parse(row.agentsRemoved) : [],
    }
  }

  if (row.type === 'stage_changed') {
    return {
      ...base,
      type: 'stage_changed',
      old_stage: row.oldStage ?? null,
      new_stage: row.newStage ?? null,
      ...(row.content ? { content: row.content } : {}),
      ...(row.agentsAdded ? { add_agents: JSON.parse(row.agentsAdded) } : {}),
    }
  }

  if (row.type === 'workflow_action') {
    if (
      !row.workflowAction ||
      !isWorkflowAction(row.workflowAction) ||
      !row.oldStage ||
      !isWorkflowStage(row.oldStage) ||
      !row.newStage ||
      !isWorkflowStage(row.newStage) ||
      row.content === null
    ) {
      throw new Error(`无效的 workflow_action 事件行: ${row.id}`)
    }
    return {
      ...base,
      type: 'workflow_action',
      workflow_action: row.workflowAction,
      old_stage: row.oldStage,
      new_stage: row.newStage,
      content: row.content,
    }
  }

  if (row.type === 'task_triggered') {
    return {
      ...base,
      type: 'task_triggered',
    }
  }

  // 通用兜底：comment / task_closed / task_reopened / tasks_linked
  return {
    ...base,
    type: row.type as TaskEvent['type'],
    content: row.content ?? undefined,
    related_task_id: row.relatedTaskId ?? undefined,
  } as TaskEvent
}
