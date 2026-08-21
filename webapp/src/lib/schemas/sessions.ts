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
  'turn_error',
  'ended',
  'failed',
] as const

export const SessionRowSchema = z.object({
  id: z.number().int().positive().safe(),
  taskId: z.number().int().positive(),
  agentId: z.number().int().positive().safe(),
  computerId: z.number().int().positive().safe(),
  desiredState: z.enum(SESSION_DESIRED_STATE_VALUES),
  desiredReason: z.enum(SESSION_DESIRED_REASON_VALUES).nullable(),
  lastStatus: z.enum(SESSION_LAST_STATUS_VALUES).nullable(),
  lastStatusAt: z.number().nullable(),
  createdAt: z.number(),
  updatedAt: z.number(),
  desiredEndedAt: z.number().nullable(),
})

export type SessionRow = z.infer<typeof SessionRowSchema>
export type SessionDesiredState = SessionRow['desiredState']
export type SessionDesiredReason = SessionRow['desiredReason']
export type SessionLastStatus = SessionRow['lastStatus']

export const SessionStatusSchema = z.discriminatedUnion('runtimePresent', [
  z
    .object({
      sessionId: z.number().int().positive().safe(),
      runtimePresent: z.literal(true),
      lastStatus: z.enum(['idle', 'turn_running', 'turn_error']),
      workdir: z.string().min(1),
    })
    .strict(),
  z
    .object({
      sessionId: z.number().int().positive().safe(),
      runtimePresent: z.literal(false),
      lastStatus: z.enum(['not_running', 'preparing', 'ended', 'failed']),
      endedAt: z.number().optional(),
      endedReason: z.string().optional(),
    })
    .strict(),
])
export type SessionStatus = z.infer<typeof SessionStatusSchema>

export const SessionMessageSchema = z.object({
  type: z.enum(['user', 'assistant', 'system']),
  uuid: z.string(),
  sessionId: z.number().int().positive().safe(),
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
