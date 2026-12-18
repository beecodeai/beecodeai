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
  /** 仅具体内置模型：可选推理强度值（不含默认；缺省/空数组表示没有强度选项） */
  reasoningEffortOptions: z.array(z.string()).optional(),
})
export type RuntimeModelInfo = z.infer<typeof RuntimeModelInfoSchema>

export const ModelApiSchema = z.enum([
  'anthropic.messages',
  'openai.chat',
  'openai.responses',
  'google.generative-ai',
])

export const ContextCompactionCapabilitySchema = z.discriminatedUnion('supported', [
  z.object({
    supported: z.literal(true),
    defaultPercent: z.number().min(0).max(100),
    minPercent: z.number().int().min(0).max(100),
    maxPercent: z.number().int().min(0).max(100),
    maxEffectivePercent: z.number().min(0).max(100),
    maxEffectiveReserveTokens: z.number().int().positive().nullable(),
    effectiveWindowLimitTokens: z.number().int().positive().nullable(),
    maxPercentWithoutWindow: z.number().min(0).max(100).nullable(),
    requiresContextWindow: z.boolean(),
  }),
  z.object({ supported: z.literal(false) }),
])

/** agent/modelOptions 响应中的内置模型部分 */
export const BuiltinModelsSchema = z.object({
  /** 该 Runtime 是否支持内置模型 */
  supported: z.boolean(),
  /** 用户是否已登录（仅 supported=true 时有意义）；读取失败时也如实上报 */
  loggedIn: z.boolean(),
  /**
   * 空态原因：前端按它决定空态动作（登录 / 重试 / 只给文案）。
   * 老 Daemon 不返回该字段，webapp 按 loggedIn 兜底。
   */
  status: z.enum(['ok', 'logged-out', 'not-installed', 'read-failed', 'empty']).optional(),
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
  /** 该引擎「其他」配置的默认协议；由 manifest providerProfile 映射。 */
  defaultModelApi: ModelApiSchema.optional(),
  /** 每个 Provider 的推荐协议与默认窗口；runtime 逻辑在 daemon。 */
  providerRecommendations: z.array(
    z.object({
      providerId: z.number().int().positive(),
      modelApi: ModelApiSchema.nullable(),
      // DSH 的 defaultContextWindows 只按它实际支持的三种协议回填；与 ModelApi 全集分开。
      defaultContextWindows: z
        .record(
          z.enum(['anthropic.messages', 'openai.chat', 'openai.responses']),
          z.number().int().positive(),
        )
        .nullable(),
    }),
  ),
  builtinModels: BuiltinModelsSchema,
  reasoningEfforts: z.array(z.string().nullable()),
  reasoningEffortModelApis: z.array(ModelApiSchema).optional(),
  contextCompaction: ContextCompactionCapabilitySchema,
  toolsModes: z.array(z.enum(['native', 'ptc', 'codemode'])),
})
export type AgentModelOptionsResponse = z.infer<typeof AgentModelOptionsResponseSchema>

export const CredentialSecretSchema = z
  .object({
    apiKey: z.string().min(1),
    baseUrl: z.string().nullable(),
    modelId: z.string().min(1),
    modelApi: ModelApiSchema,
  })
  .strict()

export const RuntimeCredentialResponseSchema = z
  .object({ credential: CredentialSecretSchema.nullable() })
  .strict()

export const RuntimeProbeResponseSchema = z.discriminatedUnion('ok', [
  z.object({ ok: z.literal(true), latencyMs: z.number().int().nonnegative() }).strict(),
  z
    .object({
      ok: z.literal(false),
      code: z.enum([
        'AuthFailed',
        'LoginExpired',
        'Network',
        'ModelUnavailable',
        'Timeout',
        'Unknown',
      ]),
      latencyMs: z.number().int().nonnegative(),
    })
    .strict(),
])

export const ToolInstallResponseSchema = z.object({ installing: z.boolean() }).strict()
export type ToolInstallResponse = z.infer<typeof ToolInstallResponseSchema>

export const CodeBuddyAuthStartResponseSchema = z
  .object({
    attemptId: z.string().uuid(),
    authUrl: z.url(),
    /** SDK 安全网（5 分钟）。 */
    expiresAt: z.number().int().positive(),
    /** 授权链接有效期（发布时刻 + 60 秒）；界面倒计时用。 */
    linkExpiresAt: z.number().int().positive(),
  })
  .strict()
export type CodeBuddyAuthStartResponse = z.infer<typeof CodeBuddyAuthStartResponseSchema>

export const CodeBuddyAuthStatusResponseSchema = z
  .object({
    status: z.enum(['pending', 'succeeded', 'failed', 'expired']),
    /** 授权链接发布时刻 + 60 秒（CLI 的 control request 超时）；只用于界面倒计时。 */
    linkExpiresAt: z.number().int().positive().optional(),
    /** 中文人话，界面直接显示。 */
    error: z.string().optional(),
    /** SDK / CLI 原始错误，进详情与日志。 */
    errorDetail: z.string().optional(),
  })
  .strict()
export type CodeBuddyAuthStatusResponse = z.infer<typeof CodeBuddyAuthStatusResponseSchema>

export const CodeBuddyAuthCancelResponseSchema = z.object({ cancelled: z.boolean() }).strict()
export type CodeBuddyAuthCancelResponse = z.infer<typeof CodeBuddyAuthCancelResponseSchema>

/** true = 退出后确认已无会话；false = 会话仍在（界面按失败处理）。 */
export const CodeBuddyAuthLogoutResponseSchema = z.object({ loggedOut: z.boolean() }).strict()
export type CodeBuddyAuthLogoutResponse = z.infer<typeof CodeBuddyAuthLogoutResponseSchema>

export const AntigravityAuthStartResponseSchema = z
  .object({
    attemptId: z.string().uuid(),
    url: z.url(),
    expiresAt: z.number().int().positive(),
  })
  .strict()
export type AntigravityAuthStartResponse = z.infer<typeof AntigravityAuthStartResponseSchema>

export const AntigravityAuthSubmitCodeResponseSchema = z
  .object({
    status: z.enum(['succeeded', 'failed', 'expired', 'cancelled']),
    error: z.string().optional(),
    errorDetail: z.string().optional(),
  })
  .strict()
export type AntigravityAuthSubmitCodeResponse = z.infer<
  typeof AntigravityAuthSubmitCodeResponseSchema
>

export const AntigravityAuthCancelResponseSchema = z.object({ cancelled: z.boolean() }).strict()
export type AntigravityAuthCancelResponse = z.infer<typeof AntigravityAuthCancelResponseSchema>

export const AntigravityAuthLogoutResponseSchema = z.object({ loggedOut: z.boolean() }).strict()
export type AntigravityAuthLogoutResponse = z.infer<typeof AntigravityAuthLogoutResponseSchema>

/** 出站严格：只回 code/message/httpStatus/rawResponse；stack 只进日志。 */
export const ProviderSelfTestErrorSchema = z
  .object({
    code: z.string(),
    message: z.string(),
    httpStatus: z.number().int().optional(),
    rawResponse: z.string().optional(),
  })
  .strict()

export const ProviderSelfTestResultSchema = z
  .object({
    modelApi: ModelApiSchema,
    modelId: z.string(),
    status: z.enum(['success', 'failed']),
    latencyMs: z.number().int().nonnegative(),
    reply: z.string().optional(),
    error: ProviderSelfTestErrorSchema.optional(),
  })
  .strict()

export const ProviderSelfTestResponseSchema = z
  .object({ results: z.array(ProviderSelfTestResultSchema) })
  .strict()
