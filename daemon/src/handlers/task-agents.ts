/**
 * Task Agents — updateAgents handler（暂停/恢复/新增 agent）
 */
import { parseInbound } from '../api-helpers'
import { getDatabase } from '../db/database'
import { closeSession, listSessions } from '../db/sessions'
import { getTask } from '../db/tasks'
import type { RpcHandler } from '../rpc'
import { RpcError } from '../rpc'
import type { TaskEvent } from '../schemas/task-events'
import { TaskUpdateAgentsParamsSchema } from '../schemas/wire-inbound/task'
import { TaskRowSchema } from '../schemas/wire-outbound/tasks'
import { ensureSessionOpen } from '../services/session-lifecycle'
import { ensureAgentSessionsStarted } from '../services/session-service'
import { handleTaskEvent } from './task-event'

export const handleTaskUpdateAgents: RpcHandler = async (ctx, rawParams) => {
  const params = parseInbound('task/updateAgents', TaskUpdateAgentsParamsSchema, rawParams)
  const db = getDatabase()
  const task = getTask(db, params.id)
  if (!task) {
    throw new RpcError('TaskNotFound', '任务 不存在')
  }

  const createdAt = Date.now()
  const add = params.add ?? []
  const remove = params.remove ?? []
  if (add.length === 0 && remove.length === 0) {
    throw new RpcError('InvalidParams', 'add 和 remove 不能同时为空')
  }

  const currentAgents = task.agent_ids
  const pausedAgents = task.paused_agent_ids

  // ─── remove → 暂停（移入 paused_agent_ids + 关闭 session） ───
  if (remove.length > 0) {
    // 关闭 remove 中每个 agent 的活跃 session
    for (const agentId of remove) {
      const sessions = listSessions(db, { taskId: params.id, agentId })
      for (const session of sessions) {
        if (session.ended_at !== null) continue
        try {
          await ctx.registry.close(session.id)
        } catch {
          // 忽略
        }
        closeSession(db, session.id)
        // 暂停时不广播 session.updated（静默关闭）
      }
    }

    // 发射 agents_paused 事件（暂停语义）
    const pausedEvent: TaskEvent = {
      id: 0,
      task_id: params.id,
      type: 'agents_paused',
      author_id: params.author_id,
      author_type: params.author_type,
      author_task_id: params.author_task_id ?? null,
      created_at: createdAt,
      add: remove,
      remove: [],
    }
    await handleTaskEvent(pausedEvent)
  }

  // ─── add → 区分"恢复暂停"和"真正新增" ───
  if (add.length > 0) {
    const pausedSet = new Set(pausedAgents)
    const toResume = add.filter((id) => pausedSet.has(id))
    const trulyNew = add.filter((id) => !currentAgents.includes(id) && !pausedSet.has(id))

    // 恢复已暂停的 agent
    if (toResume.length > 0) {
      const resumeEvent: TaskEvent = {
        id: 0,
        task_id: params.id,
        type: 'agents_paused',
        author_id: params.author_id,
        author_type: params.author_type,
        author_task_id: params.author_task_id ?? null,
        created_at: createdAt,
        add: [],
        remove: toResume,
      }
      await handleTaskEvent(resumeEvent)

      // reopen 最近已关闭的 session（保留上下文）
      for (const agentId of toResume) {
        const closedSessions = listSessions(db, { taskId: params.id, agentId }).filter(
          (s) => s.ended_at !== null,
        )
        const latest = closedSessions[0] // listSessions 按 createdAt DESC 排序
        if (latest) {
          try {
            await ensureSessionOpen(ctx.registry, latest.id)
          } catch (e) {
            console.error(`[task] Failed to reopen session ${latest.id} for agent ${agentId}:`, e)
          }
        }
      }
    }

    // 真正新的 agent
    if (trulyNew.length > 0) {
      const addEvent: TaskEvent = {
        id: 0,
        task_id: params.id,
        type: 'agents_updated',
        author_id: params.author_id,
        author_type: params.author_type,
        author_task_id: params.author_task_id ?? null,
        created_at: createdAt,
        add: trulyNew,
        remove: [],
      }
      await handleTaskEvent(addEvent)
      await ensureAgentSessionsStarted(ctx.registry, db, params.id, trulyNew)
    }
  }

  // 返回更新后的 Task
  const updatedTask = getTask(db, params.id)
  return TaskRowSchema.parse(updatedTask)
}
