import type { SessionRow } from '@/lib/schemas/sessions.js'
import type { AgentState } from '@/utils/agent-state.js'

export interface SessionConfig {
  id: string
  taskId: string
  agentId: string
  computerId: string
  desiredState: SessionRow['desired_state']
  desiredReason: SessionRow['desired_reason']
  lastStatus: SessionRow['last_status']
  lastStatusAt: number | null
  createdAt: number
  updatedAt: number
  desiredEndedAt: number | null
}

export function sessionLastStatusToAgentState(status: SessionConfig['lastStatus']): AgentState {
  if (status === 'turn_running') return 'turn-running'
  if (status === 'preparing' || status === 'idle' || status === 'ended' || status === 'failed') {
    return status
  }
  return 'idle'
}

export function isTerminalSessionStatus(status: SessionConfig['lastStatus']): boolean {
  return status === 'ended' || status === 'failed'
}

export function isActiveSessionStatus(status: SessionConfig['lastStatus']): boolean {
  return status === 'preparing' || status === 'idle' || status === 'turn_running'
}

export function getAgentStateFromSessions(
  sessions: Record<string, SessionConfig[]>,
  taskId: string,
  agentId: string,
): AgentState {
  const latest = (sessions[taskId] ?? [])
    .filter((session) => session.agentId === agentId)
    .toSorted((left, right) => right.createdAt - left.createdAt)[0]
  return sessionLastStatusToAgentState(latest?.lastStatus ?? null)
}

export type SessionRowResponse = SessionRow

export function fromApi(api: SessionRowResponse): SessionConfig {
  return {
    id: api.id,
    taskId: api.task_id,
    agentId: api.agent_id,
    computerId: api.computer_id,
    desiredState: api.desired_state,
    desiredReason: api.desired_reason,
    lastStatus: api.last_status,
    lastStatusAt: api.last_status_at,
    createdAt: api.created_at,
    updatedAt: api.updated_at,
    desiredEndedAt: api.desired_ended_at,
  }
}
