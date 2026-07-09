/**
 * Runtime 抽象接口 — 多 Runtime 支持的基础层
 *
 * IRuntime: 工厂，创建 IRuntimeSession
 * IRuntimeSession: 统一的拉模型 session 接口
 *
 * 输入通过 RuntimeSessionOptions.input 流注入（不是 prompt() 方法），
 * 因为 Claude SDK 原生是拉模型（query({prompt: AsyncIterable})），
 * 流注入是"白送的正确"——SDK 懒拉取 + consumeEvents yield 暂停 = 天然背压。
 *
 * Runtime-specific 扩展方法（如 getContextUsage）作为可选方法进通用接口，
 * 由各 Runtime 自行实现统一语义的 RuntimeContextUsageResult。不实现者
 * LongLivedSession 的鸭子兜底自动返回 unavailable。
 */

import type { SDKMessage, SDKUserMessage } from '@anthropic-ai/claude-agent-sdk'
import type { RuntimeCapabilities } from '../resources/interface'

/** 默认 Runtime 能力声明（P2 接入 ResourceScope 后更新为 'attach-pid'） */
export const DEFAULT_RUNTIME_CAPABILITIES: RuntimeCapabilities = {
  processIsolation: 'unsupported',
  hardKill: false,
  resourceStats: false,
}

export interface IRuntime {
  /** Runtime 标识符: 'claude' | 'codex' | 'opencode' | ... */
  readonly id: string
  /** 人类可读名称 */
  readonly name: string
  /** 资源管控能力声明（必填，避免 silent unsupported） */
  readonly capabilities: RuntimeCapabilities

  /**
   * 创建并启动 session。
   *
   * 输入通过 options.input 流注入（不是 prompt() 方法）：
   * - Claude: SDK 内部懒拉取，yield 暂停 = 天然背压
   * - Codex/OpenCode: for-await 消费，await run()/prompt() 阻塞 = 背压
   *
   * @returns 已启动的 session（创建即就绪，不需要额外 start()）
   */
  createSession(options: RuntimeSessionOptions): Promise<IRuntimeSession>

  /**
   * 检查是否可以恢复已有 session（可选，仅对已有 DB session 调用）。
   * 未实现时默认走"新建"路径。
   */
  canResume?(sessionId: string, workdir: string): Promise<boolean>
}

// ─── Context Usage 统一类型 ─────────────────────────────────────

export interface ContextUsagePayload {
  totalTokens: number
  maxTokens: number
  percentage: number
  rawMaxTokens?: number
  categories?: Array<{ name: string; tokens: number; color: string; isDeferred?: boolean }>
  gridRows?: unknown
  model?: string
  source?: string
}

export interface RuntimeContextUsageAvailable {
  status: 'available'
  level: 'full' | 'basic'
  usage: ContextUsagePayload
}

export interface RuntimeContextUsageUnavailable {
  status: 'unavailable'
  reason: 'sdk_not_supported' | 'no_data'
  message: string
  detail?: string
}

export type RuntimeContextUsageResult =
  | RuntimeContextUsageAvailable
  | RuntimeContextUsageUnavailable

// ─── IRuntimeSession ────────────────────────────────────────────

export interface IRuntimeSession {
  /** SDK 层面的 session ID */
  readonly sessionId: string

  /**
   * 消息输出流（拉模型）。
   *
   * 调用方通过 for-await 消费，持续产出直到 session 关闭或死亡。
   */
  messages(): AsyncIterable<SDKMessage>

  /** 中断当前 turn */
  interrupt(): Promise<void>

  /** 关闭 session，释放资源 */
  close(): Promise<void>

  /**
   * 获取当前上下文窗口用量（可选扩展能力）。
   *
   * 各 Runtime 负责把 SDK 原始数据适配为统一的 RuntimeContextUsageResult：
   * - Claude/QwenCode: 返回 SDK 原生 getContextUsage() 数据，level='full'
   * - KimiCode: 映射 getStatus()，level='basic'
   * - 其他 Runtime: 不实现此方法即可（LongLivedSession 鸭子兜底返回 unavailable）
   */
  getContextUsage?(): Promise<RuntimeContextUsageResult>
}

export interface RuntimeSessionOptions {
  /** DB sessions.id — daemon 预生成的 UUID */
  sessionId: string
  /** 工作目录 */
  workdir: string
  /** Agent ID */
  agentId: string
  /** Task ID（当前 session 所属 Task，用于注入 BEECODEAI_TASK_ID env） */
  taskId: string
  /** Agent 上下文（身份 + Repo 信息），用于构建系统提示词 */
  agentContext?: AgentContext
  /** Provider 环境变量（API key、base URL、model 等，opaque 配置袋） */
  providerEnv: Record<string, string>
  /** Prompt 输入流（= consumeEvents(drainAll→filter→format→yield)） */
  input: AsyncIterable<SDKUserMessage>
  /** 外部 Runtime 已有会话 ID，用于 resume（Codex thread ID / OpenCode session ID 等） */
  extSessionId?: string
  /** SDK resume 信号，由 computeSdkResume() 计算后传入。
   *  true → resume 已有 session；false → 新建。 */
  isResume: boolean
  /** 资源管控 scope（框架注入，Runtime 用 attachPid 挂根进程） */
  resourceScope?: import('../resources/interface').RuntimeResourceScope
}

export interface AgentContext {
  agent: { id: string; display_name: string; description: string }
  repo: {
    id: string
    repo_type: string
    git_url: string | null
    branch: string
    description: string | null
    subdirectory: string | null
    local_path: string | null
  }
}
