/**
 * Wire inbound params schemas — runtime handlers
 */
import { z } from 'zod'
import { RUNTIME_TYPES } from '../../runtime/manager'

export const AgentModelOptionsParamsSchema = z
  .object({
    runtimeType: z.enum(RUNTIME_TYPES),
    // 选中 Provider 后带上，用于计算该 Provider 的推荐协议；未选中时不传。
    provider: z
      .object({
        anthropicUrl: z.string().nullable(),
      })
      .strict()
      .optional(),
  })
  .strict()

export const RuntimeInfoParamsSchema = z.object({}).strict()
export const RuntimeInstallParamsSchema = z
  .object({
    runtimeType: z.enum(RUNTIME_TYPES),
  })
  .strict()
export const CodeBuddyAuthStartParamsSchema = z
  .object({
    attemptId: z.string().uuid(),
    environment: z.enum(['internal', 'external']),
  })
  .strict()
export const CodeBuddyAuthStatusParamsSchema = z.object({ attemptId: z.string().uuid() }).strict()
export const CodeBuddyAuthCancelParamsSchema = CodeBuddyAuthStatusParamsSchema
export type AgentModelOptionsParams = z.infer<typeof AgentModelOptionsParamsSchema>
