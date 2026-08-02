/**
 * Wire inbound params schemas — agent CRUD handlers
 */

import { z } from 'zod'
import { SlugSchema } from '../../api-helpers'
import { RUNTIME_TYPES } from '../../runtime/manager'

export const AgentListParamsSchema = z.object({}).strict()
export type AgentListParams = z.infer<typeof AgentListParamsSchema>

export const AgentGetParamsSchema = z.object({
  id: z.string().min(1, '缺少 Agent ID'),
})
export type AgentGetParams = z.infer<typeof AgentGetParamsSchema>

export const AgentCreateParamsSchema = z
  .object({
    id: SlugSchema,
    display_name: z.string().optional(),
    provider_id: z.string().optional(),
    /** Runtime 内置模型名称，空字符串表示未选择 */
    builtin_model: z.string().optional(),
    description: z.string().optional(),
    /** Runtime 类型，默认 'claude'。创建后不可修改 */
    runtime_type: z.enum(RUNTIME_TYPES).optional(),
    message_delivery_mode: z.literal('external').nullable().optional(),
    message_delivery_script: z.string().nullable().optional(),
    order: z.number().int().nullable().optional(),
  })
  .superRefine((data, ctx) => {
    const script = data.message_delivery_script?.trim() ?? ''
    if (data.message_delivery_mode === 'external' && !script) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['message_delivery_script'],
        message: '外部 Agent 必须填写消息投递脚本',
      })
    }
    if (data.message_delivery_mode !== 'external' && script) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['message_delivery_script'],
        message: '只有外部 Agent 可以配置消息投递脚本',
      })
    }
  })
export type AgentCreateParams = z.infer<typeof AgentCreateParamsSchema>

export const AgentUpdateParamsSchema = z.object({
  id: z.string().min(1, '缺少 Agent ID'),
  display_name: z.string().optional(),
  provider_id: z.string().optional(),
  /** Runtime 内置模型名称，空字符串表示未选择 */
  builtin_model: z.string().optional(),
  description: z.string().optional(),
  message_delivery_script: z.string().optional(),
  order: z.number().int().nullable().optional(),
})
export type AgentUpdateParams = z.infer<typeof AgentUpdateParamsSchema>

export const AgentDeleteParamsSchema = z.object({
  id: z.string().min(1, '缺少 Agent ID'),
})
export type AgentDeleteParams = z.infer<typeof AgentDeleteParamsSchema>

export const AgentSelfTestParamsSchema = z.object({
  agent_id: z.string().min(1, '缺少 Agent ID'),
})
export type AgentSelfTestParams = z.infer<typeof AgentSelfTestParamsSchema>

export const AgentTestMessageDeliveryParamsSchema = z.object({
  message_delivery_script: z.string().trim().min(1, '消息投递脚本不能为空'),
})
export type AgentTestMessageDeliveryParams = z.infer<typeof AgentTestMessageDeliveryParamsSchema>
