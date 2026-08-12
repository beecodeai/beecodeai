/** Task Agents — canonical membership/role update endpoint. */
import { parseInbound } from '../api-helpers'
import { getAgent } from '../db/agents'
import { getDatabase } from '../db/database'
import { getTask } from '../db/tasks'
import type { RpcHandler } from '../rpc'
import { ErrorCode, RpcError } from '../rpc'
import type { TaskEvent } from '../schemas/task-events'
import { TaskUpdateAgentsParamsSchema } from '../schemas/wire-inbound/task'
import { TaskRowSchema } from '../schemas/wire-outbound/tasks'
import { isExternalAgent } from '../services/external-agent'
import {
  type PlannedAgentUpdate,
  planAgentChanges,
  type RequestedTaskAgentChange,
} from '../services/task-agent-changes'
import { getTaskSessionCoordinator } from '../services/task-session-coordinator'
import { handleTaskEvent } from './task-event'

export const handleTaskUpdateAgents: RpcHandler = async (ctx, rawParams) => {
  const params = parseInbound('task/updateAgents', TaskUpdateAgentsParamsSchema, rawParams)
  const db = getDatabase()
  const task = getTask(db, params.id)
  if (!task) throw new RpcError('TaskNotFound', '任务不存在')
  if (task.status === 'closed') {
    throw new RpcError(ErrorCode.TaskClosed, '已关闭的任务必须先重新打开才能管理 Agent')
  }
  if (params.author_type === 'agent') {
    if (params.author_task_id !== params.id) {
      throw new RpcError(ErrorCode.PermissionDenied, '只能管理当前 Task 的成员')
    }
    if (
      !params.author_id ||
      task.executor_agent_id !== params.author_id ||
      !task.agent_ids.includes(params.author_id)
    ) {
      throw new RpcError(ErrorCode.PermissionDenied, '只有当前在岗 executor 可以管理成员')
    }
    if (!task.privileged_mode) {
      throw new RpcError(ErrorCode.PermissionDenied, '当前任务未开启特权，不能管理成员')
    }
  }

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
  for (const agentId of requestedAgentIds(requested)) {
    if (!getAgent(db, agentId)) throw new RpcError('AgentNotFound', `Agent "${agentId}" 不存在`)
  }
  for (const change of requested) {
    const agentId = 'agent_id' in change ? change.agent_id : change.to_agent_id
    const agent = getAgent(db, agentId)!
    const makesExecutableMember =
      change.action === 'assign_agent' ||
      change.action === 'resume_agent' ||
      change.action === 'assign_role'
    if (makesExecutableMember && isExternalAgent(agent)) {
      throw new RpcError('InvalidParams', `外部 Agent "${agentId}" 不能成为任务执行成员`)
    }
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
    await handleTaskEvent(event, { registry: ctx.registry })
  } else {
    // A retried no-op has no committed event to drive convergence.
    await getTaskSessionCoordinator(ctx.registry).reconcileTaskMembership(params.id)
  }

  const updatedTask = getTask(db, params.id)!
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
