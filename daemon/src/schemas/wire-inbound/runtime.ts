/**
 * Wire inbound params schemas — runtime handlers
 */
import { z } from 'zod'
import { RUNTIME_TYPES } from '../../runtime/manager'

export const AgentModelOptionsParamsSchema = z.object({
  runtimeType: z.enum(RUNTIME_TYPES),
  // Server 按 computer owner 加载的全部 Provider；用于批量计算推荐协议。
  providers: z
    .array(
      z.object({
        id: z.number().int().positive(),
        anthropicUrl: z.string().nullable(),
        openaiUrl: z.string().nullable(),
        geminiUrl: z.string().nullable().optional(),
      }),
    )
    .optional(),
})

/** 云端下发的兼容范围（可选）；非法值由 daemon 按「不受限」处理。 */
const EngineCompatParamsSchema = z
  .object({
    min: z.string().nullable().optional(),
    max: z.string().nullable().optional(),
  })
  .nullable()
  .optional()

export const RuntimeInfoParamsSchema = z.object({
  /**
   * status：只回答"这台电脑装没装"，不起进程、不联网（Agent 配置页用）；
   * manage：现行为，含版本、升级信息与系统依赖（电脑详情页用）。
   * 缺省 manage，保证旧客户端行为不变。
   */
  view: z.enum(['status', 'manage', 'engines']).optional(),
  /** 云端下发的引擎顺序与兼容范围；不传 = 保持本地顺序、不受限。 */
  engines: z
    .array(
      z.object({
        type: z.string().min(1),
        order: z.number().int().nullable().optional(),
        compat: EngineCompatParamsSchema,
      }),
    )
    .optional(),
})
export const RuntimeCredentialParamsSchema = z.object({
  runtimeType: z.enum(RUNTIME_TYPES),
})

export const RuntimeProbeParamsSchema = z.object({
  runtimeType: z.enum(['codex', 'claude', 'codebuddy', 'antigravity']),
})

export const RuntimeInstallParamsSchema = z.object({
  runtimeType: z.enum(RUNTIME_TYPES),
  /** 目标引擎的兼容范围；max 是安装/升级目标（仅支持指定版本的引擎生效）。 */
  compat: EngineCompatParamsSchema,
})
export const DependencyInstallParamsSchema = z.object({
  dependencyId: z.literal('git-for-windows'),
})

export const CodeBuddyAuthStartParamsSchema = z.object({
  attemptId: z.string().uuid(),
  environment: z.enum(['internal', 'external']),
})

export const CodeBuddyAuthStatusParamsSchema = z.object({ attemptId: z.string().uuid() })
export const CodeBuddyAuthCancelParamsSchema = CodeBuddyAuthStatusParamsSchema
/** 退出登录没有参数：目标电脑由 Server 路由决定，环境不猜（CLI 不切换环境直接清本机会话）。 */
export const CodeBuddyAuthLogoutParamsSchema = z.object({})

export const AntigravityAuthStartParamsSchema = z.object({ attemptId: z.string().uuid() })
export const AntigravityAuthSubmitCodeParamsSchema = z.object({
  attemptId: z.string().uuid(),
  code: z.string().min(1),
})
export const AntigravityAuthCancelParamsSchema = AntigravityAuthStartParamsSchema
export const AntigravityAuthLogoutParamsSchema = z.object({})

// 入站不 strict：多余字段被剥离（宽进）；Server 先升级时新增字段不会让旧 daemon 失败。
export const ProviderSelfTestParamsSchema = z.object({
  apiKey: z.string().min(1),
  anthropicUrl: z.string().nullable(),
  openaiUrl: z.string().nullable(),
  geminiUrl: z.string().nullable().optional(),
  isSupportResponsesApi: z.boolean(),
  modelId: z.string().min(1),
})
