import { isAbsolute } from 'node:path'
import { z } from 'zod'
import { MANAGED_RUNTIME_TYPES } from '../managed-runtime-manifest'

const httpUrl = z.url().refine((value) => {
  const parsed = new URL(value)
  return (
    (parsed.protocol === 'http:' || parsed.protocol === 'https:') && !parsed.search && !parsed.hash
  )
}, 'must be an HTTP(S) URL without query or fragment')

export const WorkerStartConfigSchema = z
  .object({
    runtimeType: z.enum(MANAGED_RUNTIME_TYPES),
    sessionId: z.number().int().positive().safe(),
    workerInstanceId: z.string().min(1),
    taskId: z.number().int().positive(),
    agentId: z.number().int().positive().safe(),
    serverUrl: httpUrl,
    daemonUrl: httpUrl,
    computerToken: z.string().regex(/^[1-9][0-9]*\.[A-Za-z0-9_-]{43}$/),
    cliBinDir: z.string().min(1),
    wrappersDir: z.string().min(1),
    codexCatalogDir: z.string().min(1).optional(),
    piAgentDir: z.string().min(1).optional(),
    piSessionsRoot: z.string().min(1).optional(),
    /** Pi 代码模式：显式加载内置 codemode 扩展并启用该工具。 */
    piCodemode: z.boolean().optional(),
    workdir: z.string().min(1),
    messageStorePath: z.string().min(1),
    deepseekHarnessDir: z.string().min(1).optional(),
    deepseekHarnessPatch: z.string().min(1).optional(),
    provider: z.string().min(1).optional(),
    modelId: z.string().min(1).optional(),
    /** Antigravity 内置模型家族；缺省/空表示默认模型。 */
    builtinModel: z.string().optional(),
    /** 本会话模型声明的上下文窗口（tokens）；缺省表示未声明，由 Runtime 自身默认值决定。 */
    contextWindow: z.number().int().positive().safe().optional(),
    /** daemon 解析后的上下文压缩阈值（百分比）；仅显式/默认生效时存在。 */
    contextCompactionPercent: z.number().int().min(30).max(90).nullable().optional(),
    providerEnv: z.record(z.string(), z.string()).optional(),
    modelApi: z
      .enum(['anthropic.messages', 'openai.chat', 'openai.responses', 'google.generative-ai'])
      .optional(),
    modelProviderId: z.number().int().positive().safe().optional(),
    originalBaseUrl: httpUrl.optional(),
    reasoningEffort: z.string().min(1).max(100).optional(),
    runtimeExecutable: z.string().min(1).refine(isAbsolute, 'must be an absolute path').optional(),
    runtimeNodeExecutable: z
      .string()
      .min(1)
      .refine(isAbsolute, 'must be an absolute path')
      .optional(),
    codebuddyIdentityEnv: z.record(z.string(), z.string()).optional(),
    systemPrompt: z.string().optional(),
    systemPromptFile: z.string().min(1).optional(),
    runtimeSessionId: z.string().min(1).optional(),
    initialization: z
      .object({
        cloneRoot: z.string().min(1),
        allowInitScript: z.boolean(),
        dbCommand: z.string().optional(),
      })
      .strict()
      .optional(),
  })
  .strict()

export const WorkerInputSchema = z.object({ text: z.string(), inputId: z.string().min(1) }).strict()
export const EmptyWorkerControlSchema = z.union([z.null(), z.object({}).strict()])
export const WorkerCloseSchema = z
  .union([
    z.null(),
    z
      .object({
        failure: z.object({ code: z.string(), message: z.string() }).strict().optional(),
        closeInfo: z
          .object({
            closeCause: z.string(),
            status: z.string(),
            lastActiveAt: z.number(),
            lastTurnAt: z.number().optional(),
            lastRuntimeOutputAt: z.number(),
          })
          .strict()
          .optional(),
        details: z.record(z.string(), z.unknown()).optional(),
      })
      .strict(),
  ])
  .transform((value) => value ?? {})

export type WorkerStartConfig = z.infer<typeof WorkerStartConfigSchema>
export type ResolvedWorkerConfig = WorkerStartConfig & {
  readonly runtimeEnv: Readonly<Record<string, string>>
}

/**
 * Worker 启动结果三态（adapter ↔ daemon 协议合同，task 603 L2 定稿，随代码维护）：
 * - `started`：Runtime 会话就绪；`runtimeSessionId` 与 Session 首次绑定后用于 resume。
 * - `resume-invalid`：仅当已绑定 Session 的 Runtime 原生会话确实 not_found / corrupt / incompatible 时返回。
 *   adapter 必须结构化失败并零残留，不得把「会话不存在」抛成普通失败、挂死或泄漏 Worker。
 * - `failed`：其他启动失败，按会话失败处理。
 * sessionId ↔ runtimeSessionId 严格 1:1：resume 只能在旧 Worker 异常退出后换 instance 原地续用，
 * 不得更换 Session 或覆盖 Runtime ID。
 */
export const WorkerStartupResultSchema = z.discriminatedUnion('status', [
  z
    .object({
      status: z.literal('started'),
      sessionId: z.number().int().positive().safe(),
      workerInstanceId: z.string().min(1),
      runtimeSessionId: z.string().min(1),
      warnings: z.array(z.string()),
    })
    .strict(),
  z
    .object({
      status: z.literal('resume-invalid'),
      sessionId: z.number().int().positive().safe(),
      workerInstanceId: z.string().min(1),
      reason: z.enum(['not_found', 'corrupt', 'incompatible']),
      message: z.string(),
    })
    .strict(),
  z
    .object({
      status: z.literal('failed'),
      sessionId: z.number().int().positive().safe(),
      workerInstanceId: z.string().min(1),
      message: z.string(),
    })
    .strict(),
])

export type WorkerStartupResult = z.infer<typeof WorkerStartupResultSchema>

export type RuntimeWorkerResumeInvalidReason = 'not_found' | 'corrupt' | 'incompatible'

export const RUNTIME_INTERRUPT_FAILED_MESSAGE =
  'Runtime 未能停止当前任务，该 Session 已终止。请重新启动 Session 后重试。'

/** The Runtime could not settle an interrupt and has been terminated fail-closed. */
export class RuntimeInterruptFailedError extends Error {
  constructor(cause: unknown) {
    super(RUNTIME_INTERRUPT_FAILED_MESSAGE, { cause })
    this.name = 'RuntimeInterruptFailedError'
  }
}

/**
 * Explicit history-invalid result from a Worker adapter; all other startup errors are fatal.
 * 仅用于 `resume-invalid` 三态之一；invalid resume 必须结构化失败且无 entry / Worker / lease / scope 残留。
 */
export class RuntimeWorkerResumeInvalidError extends Error {
  constructor(
    readonly reason: RuntimeWorkerResumeInvalidReason,
    message: string,
    cause?: unknown,
  ) {
    super(message, { cause })
    this.name = 'RuntimeWorkerResumeInvalidError'
  }
}
