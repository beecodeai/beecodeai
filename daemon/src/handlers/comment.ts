/**
 * RPC Handlers — Comment CRUD
 *
 * Handler 错误约定：
 * - 主动抛 RpcError 表达业务错误（特定错误码 + message）
 * - 其它异常由 app-builder dispatcher 兜底转 InternalError（含日志）
 *
 * 投递机制：
 * - Comment 作为 TaskEvent 由 handleTaskEvent 处理
 * - handleTaskEvent 内部双写（写表 + push 到各 session TurnQueue）
 * - 所以这里只需调 handleTaskEvent，不再需要手动投递
 *
 * 引用提取：
 * - mentioned_agent_ids 由后端从 content 中自动提取（mention://agent/ 链接）
 * - 任务引用由后端从 content 中自动提取（mention://task/ 链接），自动创建 tasks_linked 事件
 */

import { eq } from 'drizzle-orm'
import { parseInbound } from '../api-helpers'
import { getDatabase } from '../db/database'
import { tasks } from '../db/schema'
import { getTask } from '../db/tasks'
import type { RpcHandler } from '../rpc'
import { RpcError } from '../rpc'
import type { TaskEvent } from '../schemas/task-events'
import { CommentCreateParamsSchema, CommentListParamsSchema } from '../schemas/wire-inbound/comment'
import { CommentRowSchema } from '../schemas/wire-outbound/comments'
import { ensureAgentSessionsStarted } from '../services/session-service'
import { EXCLUDED_MENTION_AGENT_IDS, extractMentions } from '../utils/markdown-mentions'
import { handleTaskEvent, listCommentEvents } from './task-event'

export const handleCommentList: RpcHandler = async (_ctx, rawParams) => {
  const params = parseInbound('comment/list', CommentListParamsSchema, rawParams)

  const db = getDatabase()
  const task = getTask(db, params.task_id)
  if (!task) {
    throw new RpcError('TaskNotFound', '任务 不存在')
  }

  return listCommentEvents(db, params.task_id).map((c) => CommentRowSchema.parse(c))
}

export const handleCommentCreate: RpcHandler = async (ctx, rawParams) => {
  const params = parseInbound('comment/create', CommentCreateParamsSchema, rawParams)

  const db = getDatabase()
  const task = getTask(db, params.task_id)
  if (!task) {
    throw new RpcError('TaskNotFound', '任务 不存在')
  }

  // 从 content 中自动提取 mentions
  const { agent_ids: rawAgentIds, task_ids: mentionedTaskIds } = extractMentions(params.content)
  // 排除不应自动分配的 agent（如 @boss 仅表示通知，不是分配）
  const mentionedAgentIds = rawAgentIds.filter((id) => !EXCLUDED_MENTION_AGENT_IDS.has(id))

  // 创建 comment 事件（handleTaskEvent 内部会双写 push 到各 session TurnQueue）
  const commentEvent: TaskEvent = {
    id: 0, // 会在 handleTaskEvent 中更新
    task_id: params.task_id,
    type: 'comment',
    author_id: params.author_id ?? null,
    author_type: params.author_type,
    created_at: Date.now(),
    content: params.content,
  }

  await handleTaskEvent(commentEvent)

  // 处理 mentioned agents：自动分配未分配的 agents
  if (mentionedAgentIds.length > 0) {
    const currentAgents = task.agent_ids
    const agentsToAdd = mentionedAgentIds.filter((agentId) => !currentAgents.includes(agentId))

    if (agentsToAdd.length > 0) {
      const agentsEvent: TaskEvent = {
        id: 0,
        task_id: params.task_id,
        type: 'agents_updated',
        author_id: params.author_id ?? null,
        author_type: params.author_type,
        created_at: Date.now(),
        add: agentsToAdd,
        remove: [],
      }
      await handleTaskEvent(agentsEvent)

      // 为新分配的 agent 创建 session 并启动
      await ensureAgentSessionsStarted(ctx.registry, db, params.task_id, agentsToAdd)
    }
  }

  // 处理任务引用：自动创建 tasks_linked 事件
  if (mentionedTaskIds.length > 0) {
    // 查询当前任务的 relatedIds（DB 字段，不在 TaskRow 中）
    const taskRow = db
      .select({ relatedIds: tasks.relatedIds })
      .from(tasks)
      .where(eq(tasks.id, params.task_id))
      .get() as { relatedIds: string | null } | undefined
    const existingRelatedIds: string[] = taskRow?.relatedIds ? JSON.parse(taskRow.relatedIds) : []

    for (const relatedTaskId of mentionedTaskIds) {
      // 跳过自引用
      if (relatedTaskId === params.task_id) continue
      // 跳过不存在的任务
      const relatedTask = getTask(db, relatedTaskId)
      if (!relatedTask) continue
      // 跳过已关联的任务
      if (existingRelatedIds.includes(relatedTaskId)) continue

      const linkEvent: TaskEvent = {
        id: 0,
        task_id: params.task_id,
        type: 'tasks_linked',
        author_id: params.author_id ?? null,
        author_type: params.author_type,
        created_at: Date.now(),
        related_task_id: relatedTaskId,
      }
      await handleTaskEvent(linkEvent)
    }
  }

  // 返回 Comment 响应
  return {
    id: commentEvent.id,
    repo_id: task.repo_id,
    task_id: params.task_id,
    author_id: params.author_id ?? null,
    author_type: params.author_type,
    content: params.content,
    created_at: commentEvent.created_at,
  }
}
