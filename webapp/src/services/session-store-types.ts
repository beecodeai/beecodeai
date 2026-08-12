import type { SessionRow } from '@/lib/schemas/sessions.js'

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
