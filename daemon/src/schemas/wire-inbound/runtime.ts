/**
 * Wire inbound params schemas — runtime handlers
 */
import { z } from 'zod'
import { RUNTIME_TYPES } from '../../runtime/manager'

export const AgentModelOptionsParamsSchema = z.object({
  runtimeType: z.enum(RUNTIME_TYPES),
  // 选中 Provider 后带上，用于计算该 Provider 的推荐协议；未选中时不传。
  provider: z
    .object({
      anthropicUrl: z.string().nullable(),
      openaiUrl: z.string().nullable(),
    })

    .optional(),
})

export const RuntimeInfoParamsSchema = z.object({})
export const RuntimeInstallParamsSchema = z.object({
  runtimeType: z.enum(RUNTIME_TYPES),
})

export const CodeBuddyAuthStartParamsSchema = z.object({
  attemptId: z.string().uuid(),
  environment: z.enum(['internal', 'external']),
})

export const CodeBuddyAuthStatusParamsSchema = z.object({ attemptId: z.string().uuid() })
export const CodeBuddyAuthCancelParamsSchema = CodeBuddyAuthStatusParamsSchema
export type AgentModelOptionsParams = z.infer<typeof AgentModelOptionsParamsSchema>
