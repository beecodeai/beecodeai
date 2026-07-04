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

  const currentAgents = task.agent_ids
  const pausedAgents = task.paused_agent_ids

  // 计算目标状态：从当前出发，应用 add/pause/remove
  const addedSet = new Set(add)
  const pauseSet = new Set(pause)
  const removeSet = new Set(remove)

  // ─── add：从 paused 移回 active，或新增到 active ───
  // 先处理 pause/resume 的 session 管理
  for (const agentId of add) {
    const isPaused = pausedAgents.includes(agentId)
    if (isPaused) {
      // 恢复暂停：reopen 最近已关闭的 session
      const closedSessions = listSessions(db, { taskId: params.id, agentId }).filter(
        (s) => s.ended_at !== null,
      )
      const latest = closedSessions[0]
      if (latest) {
        try {
          await ensureSessionOpen(ctx.registry, latest.id)
        } catch (e) {
          console.error(`[task] Failed to reopen session ${latest.id} for agent ${agentId}:`, e)
        }
      }
    }
  }

  // ─── pause：关闭活跃 session ───
  for (const agentId of pause) {
    const sessions = listSessions(db, { taskId: params.id, agentId })
    for (const session of sessions) {
      if (session.ended_at !== null) continue
      try {
        await ctx.registry.close(session.id)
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
        await ctx.registry.close(session.id)
      } catch {
        // 忽略
      }
      closeSession(db, session.id)
    }
  }

  // 计算目标 agent_ids 和 paused_agent_ids
  const newAgentIds: string[] = []
  for (const id of currentAgents) {
    if (!pauseSet.has(id) && !removeSet.has(id)) {
      newAgentIds.push(id)
    }
  }
  for (const id of add) {
    if (!newAgentIds.includes(id)) {
      newAgentIds.push(id)
    }
  }

  const newPausedIds: string[] = []
  for (const id of pausedAgents) {
    if (!addedSet.has(id) && !removeSet.has(id)) {
      newPausedIds.push(id)
    }
  }
  for (const id of pause) {
    if (!newPausedIds.includes(id)) {
      newPausedIds.push(id)
    }
  }

  // 发射 agents_updated 事件（added/paused/removed 是本次操作涉及的 agent）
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
  const trulyNew = add.filter(
    (id) => !currentAgents.includes(id) && !pausedAgents.includes(id),
  )
  if (trulyNew.length > 0) {
    await ensureAgentSessionsStarted(ctx.registry, db, params.id, trulyNew)
  }

  // 返回更新后的 Task
  const updatedTask = getTask(db, params.id)
  return TaskRowSchema.parse(updatedTask)
}
