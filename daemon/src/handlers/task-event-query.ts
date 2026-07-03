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
import type { TaskEvent } from '../schemas/task-events'

/**
 * 获取 Task 的事件列表
 *
 * task_created 事件的 repo_id / recurring 字段不在 task_events 表里持久化，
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

  // 查 task 拿 repo_id + recurring 字段（task_created 事件需要回填）
  const task = db.select().from(tasks).where(eq(tasks.id, taskId)).get()
  const taskMeta: TaskMetaForEvent = {
    repoId: task?.repoId ?? '',
    isRecurring: Boolean(task?.isRecurring ?? false),
    recurrenceRule: task?.recurrenceRule ?? null,
    dtstart: task?.dtstart ?? null,
    recurringAgentIds: task?.recurringAgentIds
      ? JSON.parse(task.recurringAgentIds as string)
      : null,
  }

  return events.map((row) => toTaskEventResponse(row, taskMeta))
}

/**
 * 获取 Task 的 Comment 事件列表（从 task_events 表查询）
 *
 * 返回 CommentRow 格式的数据，用于替代已删除的 comments 表。
 */
export function listCommentEvents(
  db: DrizzleDb,
  taskId: string,
): Array<{
  id: number
  repo_id: string
  task_id: string
  author_id: string | null
  author_type: 'agent' | 'human'
  content: string
  created_at: number
}> {
  // 包含 comment + 带 content 的 stage_changed + task_created（任务描述即为第一条评论）
  const events = db
    .select()
    .from(taskEvents)
    .where(
      and(
        eq(taskEvents.taskId, taskId),
        or(
          eq(taskEvents.type, 'comment'),
          and(eq(taskEvents.type, 'stage_changed'), isNotNull(taskEvents.content)),
          and(eq(taskEvents.type, 'task_created'), isNotNull(taskEvents.content)),
        ),
      ),
    )
    .orderBy(asc(taskEvents.createdAt))
    .all()

  // 获取 task 信息以获取 repo_id
  const task = db.select().from(tasks).where(eq(tasks.id, taskId)).get()
  const repoId = task?.repoId ?? ''

  return events.map((event) => ({
    id: event.id,
    repo_id: repoId,
    task_id: event.taskId,
    author_id: event.authorId,
    // comment 表语义：author_type 仅 'agent' | 'human'（system 类型由 daemon 内部事件用，
    // 不通过 comment 表暴露，但若历史数据出现 system 也降级为 'human' 兜底）
    author_type: event.authorType === 'agent' ? 'agent' : 'human',
    content: event.content ?? '',
    created_at: event.createdAt,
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

interface TaskEventDbRow {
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
  agentsRemoved: string | null
  relatedTaskId: string | null
  oldStage: string | null
  newStage: string | null
}

/**
 * Task 元数据（从 tasks 表查回填给事件）
 */
interface TaskMetaForEvent {
  repoId: string
  isRecurring: boolean
  recurrenceRule: string | null
  dtstart: number | null
  recurringAgentIds: string[] | null
}

/**
 * 将数据库行转换为事件响应
 *
 * @param taskMeta task 元数据（从 tasks 表查回填给 task_created 事件）
 */
export function toTaskEventResponse(row: TaskEventDbRow, taskMeta: TaskMetaForEvent): TaskEvent {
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
      new_title: row.newTitle ?? '',
      repo_id: taskMeta.repoId,
      ...(row.content ? { content: row.content } : {}),
      is_recurring: taskMeta.isRecurring,
      recurrence_rule: taskMeta.recurrenceRule,
      ...(taskMeta.dtstart !== null ? { dtstart: taskMeta.dtstart } : {}),
      ...(taskMeta.recurringAgentIds !== null
        ? { recurring_agent_ids: taskMeta.recurringAgentIds }
        : {}),
    }
  }

  if (row.type === 'agents_updated') {
    return {
      ...base,
      type: 'agents_updated',
      add: row.agentsAdded ? JSON.parse(row.agentsAdded) : [],
      remove: row.agentsRemoved ? JSON.parse(row.agentsRemoved) : [],
    }
  }

  if (row.type === 'agents_paused') {
    return {
      ...base,
      type: 'agents_paused',
      add: row.agentsAdded ? JSON.parse(row.agentsAdded) : [],
      remove: row.agentsRemoved ? JSON.parse(row.agentsRemoved) : [],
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

  if (row.type === 'task_triggered') {
    return {
      ...base,
      type: 'task_triggered',
    }
  }

  return {
    ...base,
    type: row.type as TaskEvent['type'],
    content: row.content ?? undefined,
    old_title: row.oldTitle ?? undefined,
    new_title: row.newTitle ?? undefined,
    related_task_id: row.relatedTaskId ?? undefined,
  } as TaskEvent
}
