import type { SessionRow } from '@/lib/schemas/sessions.js'

export interface SessionConfig {
  id: number
  taskId: number
  agentId: number
  computerId: number
  desiredState: SessionRow['desiredState']
  desiredReason: SessionRow['desiredReason']
  lastStatus: SessionRow['lastStatus']
  lastStatusAt: number | null
  createdAt: number
  updatedAt: number
  desiredEndedAt: number | null
}

export type SessionRowResponse = SessionRow

export function fromApi(api: SessionRowResponse): SessionConfig {
  return {
    id: api.id,
    taskId: api.taskId,
    agentId: api.agentId,
    computerId: api.computerId,
    desiredState: api.desiredState,
    desiredReason: api.desiredReason,
    lastStatus: api.lastStatus,
    lastStatusAt: api.lastStatusAt,
    createdAt: api.createdAt,
    updatedAt: api.updatedAt,
    desiredEndedAt: api.desiredEndedAt,
  }
}
