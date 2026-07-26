/** Task Agents — canonical membership/role update endpoint. */
import { parseInbound } from '../api-helpers'
import { getAgent } from '../db/agents'
import { getDatabase } from '../db/database'
import { closeSession, listSessions } from '../db/sessions'
import { getTask } from '../db/tasks'
import type { RpcHandler } from '../rpc'
import { ErrorCode, RpcError } from '../rpc'
import type { TaskEvent } from '../schemas/task-events'
import { TaskUpdateAgentsParamsSchema } from '../schemas/wire-inbound/task'
import { TaskRowSchema } from '../schemas/wire-outbound/tasks'
import { ensureAgentSessionsStarted } from '../services/session-service'
import { writeSystemComment } from '../services/system-comment'
import {
  type PlannedAgentUpdate,
  planAgentChanges,
  type RequestedTaskAgentChange,
} from '../services/task-agent-changes'
import { handleTaskEvent } from './task-event'

export const handleTaskUpdateAgents: RpcHandler = async (ctx, rawParams) => {
  const params = parseInbound('task/updateAgents', TaskUpdateAgentsParamsSchema, rawParams)
  const db = getDatabase()
  const task = getTask(db, params.id)
  if (!task) throw new RpcError('TaskNotFound', '任务不存在')

  const usesChanges = params.changes !== undefined
  if (
    usesChanges &&
    (params.add !== undefined || params.pause !== undefined || params.remove !== undefined)
  ) {
    throw new RpcError(ErrorCode.MixedAgentUpdateFormat, 'changes 与 add/pause/remove 不能同时出现')
  }
  const requested: RequestedTaskAgentChange[] =
    params.changes ?? legacyChanges(task, params.add ?? [], params.pause ?? [], params.remove ?? [])
  if (requested.length === 0) {
    throw new RpcError('InvalidParams', 'add / pause / remove 不能同时为空')
  }
  if (usesChanges && params.changes?.some((change) => change.action === 'assign_role')) {
    if (params.author_type !== 'human') {
      throw new RpcError('PermissionDenied', '只有 Boss 可以交接职责')
    }
    if (!params.changes.some((change) => change.action === 'remove_agent')) {
      throw new RpcError(
        ErrorCode.InvalidRoleAssignment,
        'updateAgents 的 assign_role 只能用于移除时交接',
      )
    }
  }

  for (const agentId of requestedAgentIds(requested)) {
    if (!getAgent(db, agentId)) throw new RpcError('AgentNotFound', `Agent "${agentId}" 不存在`)
  }

  let plan: PlannedAgentUpdate
  try {
    plan = planAgentChanges(task, requested)
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    const [code] = message.split(': ', 1)
    const errorCode = {
      ConflictingAgentChange: ErrorCode.ConflictingAgentChange,
      RoleHandoffRequired: ErrorCode.RoleHandoffRequired,
      RoleTargetNotMember: ErrorCode.RoleTargetNotMember,
      InvalidRoleAssignment: ErrorCode.InvalidRoleAssignment,
      AgentPaused: ErrorCode.AgentPaused,
    }[code ?? '']
    throw new RpcError(errorCode ?? ErrorCode.InvalidParams, message)
  }

  if (plan.changes.length > 0) {
    const event: TaskEvent = {
      id: 0,
      task_id: params.id,
      type: 'agents_updated',
      author_id: params.author_id,
      author_type: params.author_type,
      author_task_id: params.author_task_id ?? null,
      created_at: Date.now(),
      changes: plan.changes,
    }
    await handleTaskEvent(event)
  }

  const updatedTask = getTask(db, params.id)!
  await reconcileTaskSessions(ctx, params.id, updatedTask.agent_ids)
  return TaskRowSchema.parse(updatedTask)
}

function legacyChanges(
  task: { agent_ids: string[]; paused_agent_ids: string[] },
  add: string[],
  pause: string[],
  remove: string[],
): RequestedTaskAgentChange[] {
  return [
    ...add.map((agent_id) => ({
      action: task.paused_agent_ids.includes(agent_id)
        ? ('resume_agent' as const)
        : ('assign_agent' as const),
      agent_id,
    })),
    ...pause.map((agent_id) => ({ action: 'pause_agent' as const, agent_id })),
    ...remove.map((agent_id) => ({ action: 'remove_agent' as const, agent_id })),
  ]
}

function requestedAgentIds(changes: RequestedTaskAgentChange[]): string[] {
  return [
    ...new Set(
      changes.map((change) => ('agent_id' in change ? change.agent_id : change.to_agent_id)),
    ),
  ]
}

/** Converges process state even for a network retry whose domain event is a no-op. */
export async function reconcileTaskSessions(
  ctx: Parameters<RpcHandler>[0],
  taskId: string,
  activeAgentIds: string[],
): Promise<void> {
  const db = getDatabase()
  const active = new Set(activeAgentIds)
  for (const session of listSessions(db, { taskId })) {
    if (session.ended_at !== null || active.has(session.agent_id)) continue
    try {
      await ctx.registry.close(session.id, { closeCause: 'agent_paused' })
    } catch (error) {
      await writeSystemComment(taskId, [
        `关闭 Agent ${session.agent_id} 的 Session ${session.id} 失败：${String(error)}`,
      ])
    }
    closeSession(db, session.id)
  }
  await ensureAgentSessionsStarted(ctx.registry, db, taskId, activeAgentIds, {
    onPrepareErrors: writeSystemComment,
  })
}
