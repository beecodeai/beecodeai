/**
 * Task Agents — updateAgents handler（新增/暂停/移除 agent）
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
import { writeSystemComment } from '../services/system-comment'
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
  const pause = params.pause ?? []
  const remove = params.remove ?? []

  if (add.length === 0 && pause.length === 0 && remove.length === 0) {
    throw new RpcError('InvalidParams', 'add / pause / remove 不能同时为空')
  }

  // 防御：add / pause / remove 三数组两两不相交
  const pauseSet = new Set(pause)
  const removeSet = new Set(remove)
  for (const id of add) {
    if (pauseSet.has(id)) {
      throw new RpcError('InvalidParams', `agent "${id}" 同时出现在 add 和 pause 中`)
    }
    if (removeSet.has(id)) {
      throw new RpcError('InvalidParams', `agent "${id}" 同时出现在 add 和 remove 中`)
    }
  }
  for (const id of pause) {
    if (removeSet.has(id)) {
      throw new RpcError('InvalidParams', `agent "${id}" 同时出现在 pause 和 remove 中`)
    }
  }

  const currentAgents = task.agent_ids
  const pausedAgents = task.paused_agent_ids

  // ─── add：恢复暂停的 session ───
  for (const agentId of add) {
    if (pausedAgents.includes(agentId)) {
      const closedSessions = listSessions(db, { taskId: params.id, agentId }).filter(
        (s) => s.ended_at !== null && s.ended_reason !== 'abandoned',
      )
      const latest = closedSessions[0]
      if (latest) {
        try {
          await ensureSessionOpen(ctx.registry, latest.id)
        } catch (e) {
          console.error(`[task] Failed to reopen session ${latest.id} for agent ${agentId}:`, e)
        }
      } else {
        // 所有 session 都是 abandoned 或没有历史 → 创建新 session
        await ensureAgentSessionsStarted(ctx.registry, db, params.id, [agentId], {
          onPrepareErrors: writeSystemComment,
        })
      }
    }
  }

  // ─── pause：关闭活跃 session ───
  for (const agentId of pause) {
    const sessions = listSessions(db, { taskId: params.id, agentId })
    for (const session of sessions) {
      if (session.ended_at !== null) continue
      try {
        await ctx.registry.close(session.id, { closeCause: 'agent_paused' })
      } catch {
        // 忽略
      }
      closeSession(db, session.id)
    }
  }

  // ─── remove：关闭活跃 session ───
  for (const agentId of remove) {
    const sessions = listSessions(db, { taskId: params.id, agentId })
    for (const session of sessions) {
      if (session.ended_at !== null) continue
      try {
        await ctx.registry.close(session.id, { closeCause: 'agent_paused' })
      } catch {
        // 忽略
      }
      closeSession(db, session.id)
    }
  }

  // 发射 agents_updated 事件（投影根据 added/paused/removed 计算目标状态）
  const event: TaskEvent = {
    id: 0,
    task_id: params.id,
    type: 'agents_updated',
    author_id: params.author_id,
    author_type: params.author_type,
    author_task_id: params.author_task_id ?? null,
    created_at: createdAt,
    added: add,
    paused: pause,
    removed: remove,
  }
  await handleTaskEvent(event)

  // 启动新增的 agent session
  const trulyNew = add.filter((id) => !currentAgents.includes(id) && !pausedAgents.includes(id))
  if (trulyNew.length > 0) {
    await ensureAgentSessionsStarted(ctx.registry, db, params.id, trulyNew, {
      onPrepareErrors: writeSystemComment,
    })
  }

  // 返回更新后的 Task
  const updatedTask = getTask(db, params.id)
  return TaskRowSchema.parse(updatedTask)
}
