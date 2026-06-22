/**
 * Wire inbound params schemas — subagent handlers (Phase 2 segment 3)
 */

import { z } from 'zod'

export const ListSubagentsParamsSchema = z.object({
  sessionId: z.string().min(1),
  dir: z.string().optional(),
})
export type ListSubagentsParams = z.infer<typeof ListSubagentsParamsSchema>

export const GetSubagentMessagesParamsSchema = z.object({
  sessionId: z.string().min(1),
  agentId: z.string().min(1),
  dir: z.string().optional(),
  limit: z.number().optional(),
  offset: z.number().optional(),
})
export type GetSubagentMessagesParams = z.infer<typeof GetSubagentMessagesParamsSchema>
