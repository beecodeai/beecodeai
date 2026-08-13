import { z } from 'zod'

export const SESSION_DESIRED_STATE_VALUES = ['active', 'ended'] as const
export const SESSION_DESIRED_REASON_VALUES = [
  'task_lifecycle',
  'agent_paused',
  'close',
  'abandon',
  'computer_deleted',
] as const
export const SESSION_LAST_STATUS_VALUES = [
  'not_running',
  'preparing',
  'idle',
  'turn_running',
  'ended',
  'failed',
] as const

export const SessionRowSchema = z.object({
  id: z.string(),
  task_id: z.string(),
  agent_id: z.string(),
  computer_id: z.string(),
  desired_state: z.enum(SESSION_DESIRED_STATE_VALUES),
  desired_reason: z.enum(SESSION_DESIRED_REASON_VALUES).nullable(),
  last_status: z.enum(SESSION_LAST_STATUS_VALUES).nullable(),
  last_status_at: z.number().nullable(),
  created_at: z.number(),
  updated_at: z.number(),
  desired_ended_at: z.number().nullable(),
})

export type SessionRow = z.infer<typeof SessionRowSchema>
export type SessionDesiredState = SessionRow['desired_state']
export type SessionDesiredReason = SessionRow['desired_reason']
export type SessionLastStatus = SessionRow['last_status']

export const SessionMessageSchema = z.object({
  type: z.enum(['user', 'assistant', 'system']),
  uuid: z.string(),
  session_id: z.string(),
  message: z.unknown(),
  parent_tool_use_id: z.null(),
})
export type SessionMessage = z.infer<typeof SessionMessageSchema>

export const ElicitationRequestSchema = z.object({
  serverName: z.string(),
  message: z.string(),
  mode: z.enum(['form', 'url']).optional(),
  url: z.string().optional(),
  elicitationId: z.string().optional(),
  requestedSchema: z.record(z.string(), z.unknown()).optional(),
  title: z.string().optional(),
  displayName: z.string().optional(),
  description: z.string().optional(),
})
export type ElicitationRequest = z.infer<typeof ElicitationRequestSchema>
