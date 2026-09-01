/**
 * Wire inbound params schemas — runtime handlers
 */
import { z } from 'zod'
import { RUNTIME_TYPES } from '../../runtime/manager'

export const AgentModelOptionsParamsSchema = z
  .object({
    runtimeType: z.enum(RUNTIME_TYPES),
  })
  .strict()

export const RuntimeInfoParamsSchema = z.object({}).strict()
export const RuntimeInstallParamsSchema = z
  .object({
    runtimeType: z.enum(RUNTIME_TYPES),
  })
  .strict()
export type AgentModelOptionsParams = z.infer<typeof AgentModelOptionsParamsSchema>
