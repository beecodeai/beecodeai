/**
 * Wire outbound schemas — runtime handlers
 */
import { z } from 'zod'

/** 单个模型条目 */
export const RuntimeModelInfoSchema = z.object({
  /** 模型标识（value），空字符串表示默认模型 */
  value: z.string(),
  /** 显示名称 */
  displayName: z.string(),
  /** 描述信息 */
  description: z.string(),
})
export type RuntimeModelInfo = z.infer<typeof RuntimeModelInfoSchema>

export const ModelApiSchema = z.enum(['anthropic.messages', 'openai.chat', 'openai.responses'])

/** agent/modelOptions 响应中的内置模型部分 */
export const BuiltinModelsSchema = z.object({
  /** 该 Runtime 是否支持内置模型 */
  supported: z.boolean(),
  /** 用户是否已登录（仅 supported=true 时有意义） */
  loggedIn: z.boolean(),
  /** 登录账号信息 */
  account: z
    .object({
      email: z.string().optional(),
      organization: z.string().optional(),
    })
    .nullable(),
  /** 可用模型列表，第一项为默认模型（value=""） */
  items: z.array(RuntimeModelInfoSchema),
  /** 空态提示文案（supported=false / 未登录 / 获取失败时由后端填充） */
  emptyMessage: z.string(),
})
export type BuiltinModels = z.infer<typeof BuiltinModelsSchema>

export const AgentModelOptionsResponseSchema = z.object({
  modelApis: z.array(ModelApiSchema),
  /**
   * 命中官方 DeepSeek / MiMo（且 Runtime 支持对应协议）时的推荐协议，否则 null。
   * DeepSeek Harness → anthropic.messages；mimocode → openai.chat。
   */
  recommendedModelApi: ModelApiSchema.nullable(),
  builtinModels: BuiltinModelsSchema,
  reasoningEfforts: z.array(z.string().nullable()),
  toolsModes: z.array(z.enum(['native', 'ptc'])),
})
export type AgentModelOptionsResponse = z.infer<typeof AgentModelOptionsResponseSchema>

export const ToolInstallResponseSchema = z.object({ installing: z.boolean() }).strict()
export type ToolInstallResponse = z.infer<typeof ToolInstallResponseSchema>

export const CodeBuddyAuthStartResponseSchema = z
  .object({
    attemptId: z.string().uuid(),
    authUrl: z.url(),
    expiresAt: z.number().int().positive(),
  })
  .strict()
export type CodeBuddyAuthStartResponse = z.infer<typeof CodeBuddyAuthStartResponseSchema>

export const CodeBuddyAuthStatusResponseSchema = z
  .object({
    status: z.enum(['pending', 'succeeded', 'failed', 'expired']),
    error: z.string().optional(),
  })
  .strict()
export type CodeBuddyAuthStatusResponse = z.infer<typeof CodeBuddyAuthStatusResponseSchema>

export const CodeBuddyAuthCancelResponseSchema = z.object({ cancelled: z.boolean() }).strict()
export type CodeBuddyAuthCancelResponse = z.infer<typeof CodeBuddyAuthCancelResponseSchema>
