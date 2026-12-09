/**
 * Runtime 抽象接口 — 多 Runtime 支持的基础层
 *
 * IRuntime: 工厂，创建 IRuntimeSession
 * IRuntimeSession: 统一的 push 模型 session 接口
 *
 * 输入通过 prompt() 方法 push（不是构造期 AsyncIterable），
 * Runtime 内部根据 turn 状态决定起新 turn 还是 steer 注入活跃 turn。
 * 输出通过 messages() 持久流（跨 turn，非 per-turn）。
 *
 * 两族实现：
 * - 直接 IRuntimeSession 实现 (Claude/QwenCode/Goose): prompt() push 到
 *   内部 inbox → SDK/ACP streamInput drain
 * - TurnOrientedSession 子类 (Codex/KimiCode/OpenCode/CodeBuddy): 显式状态机，
 *   prompt() → idle 起 launchTurn / running 走 steer / 竞态兜底
 *
 * Runtime-specific 扩展方法（如 getContextUsage）作为可选方法进通用接口，
 * 由各 Runtime 自行实现统一语义的 RuntimeContextUsageResult。不实现者
 * LongLivedSession 的鸭子兜底自动返回 unavailable。
 */

import type { SDKMessage } from '@anthropic-ai/claude-agent-sdk'
import type { RuntimeCapabilities, ScopeCleanupOutcome } from '../resources/interface'
import type { RawContentType } from '../session/message-store/types'

export interface IRuntime {
  /** Runtime 标识符: 'claude' | 'codex' | 'opencode' | ... */
  readonly id: string
  /** 人类可读名称 */
  readonly name: string
  /** 资源管控能力声明（必填，避免 silent unsupported） */
  readonly capabilities: RuntimeCapabilities
  /**
   * 获取 Runtime SDK/CLI 版本号（通过 CLI 命令或 SDK API 获取）。
   * 未实现时返回 undefined。
   */
  getVersion?(): Promise<string | undefined>

  /**
   * 创建并启动 session。
   *
   * 输入通过 prompt() 方法 push 注入，Runtime 内部根据 turn 状态
   * 决定起新 turn 还是 steer 注入活跃 turn。
   *
   * @returns 已启动的 session（创建即就绪，不需要额外 start()）
   */
  createSession(options: RuntimeSessionOptions): Promise<IRuntimeSession>

  /**
   * 检查是否可以恢复已有 session（可选，仅对已有 DB session 调用）。
   * 未实现时默认走"新建"路径。
   */
  canResume?(runtimeSessionId: string, workdir: string, taskId?: number): Promise<boolean>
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

export type RuntimeFact<T> =
  | { status: 'available'; value: T; source: string; observedAt: number }
  | {
      status: 'unavailable'
      reason: 'sdk_not_supported' | 'no_data'
      message: string
    }

export interface RuntimeContextInfo {
  contextWindow: number
  tokensUsed: number
  tokensLeft: number
  usagePercent: number
}

export interface SessionRuntimeInfo {
  runtime: string
  context: RuntimeFact<RuntimeContextInfo>
  model: RuntimeFact<string>
  reasoningEffort: RuntimeFact<string>
}

export type SessionContextUsage =
  | {
      status: 'available'
      level: 'full' | 'basic'
      usage: RuntimeContextInfo & { model?: string; source?: string }
      runtime: string
    }
  | {
      status: 'unavailable'
      reason: 'sdk_not_supported' | 'no_data'
      message: string
      detail?: string
      runtime: string
    }

// ─── RuntimeOutput ──────────────────────────────────────────────

/**
 * 适配器 → 框架的运行期输出信封。
 *
 * **只有这三个字段（raw / normalized / rawContentType），禁止再加字段。**
 * 生命周期/框架信号一律走 raw control fact：
 *   rawContentType: 'control_fact'，raw = { type: <SignalType>, ... }
 * 现有信号（框架在 worker / 进程内 sink 边界按 raw.type 识别）：
 *   - TurnStarted          → 框架分配 turnId，落 durable TurnStarted 事实（adapter 不产 turnId）
 *   - InputConsumed        → 直接作为 durable InputConsumed 事实落库（按输入回执）
 *   - ContinuationRequested → 框架缓存，随本轮 TurnEnded 事实写 continuationPrompt 并入队合成 prompt
 *   - SubagentActivityChanged → 后台子代理活跃性；有活跃子代理时会话保持「运行中」，且无 turn 时可投递中断
 *   - JobActivityChanged → 后台命令活跃性；有活跃后台命令时会话保持「运行中」，且无 turn 时可投递中断
 * **TurnEnded 仍是框架单点物化**：由 adapter 产出的终态 `result` 归一化消息驱动
 * （worker-session 映射 outcome/error/interrupted），不改成各 adapter 直产事实——
 * outcome 映射只留一个家，避免声明漂移。
 * 以后新增信号：先定义 SignalType（Pascal，与事实/概念同名），在此清单登记，
 * 并在 worker-session 与 sink-factory 的边界识别处加分支；**不得加字段**。
 *
 * raw: 单条原始事实（上游 ThreadItem/Part/delta/Error 等）
 * normalized: 0..N 条对外 SDKMessage（dropped/delta-only 时空数组）
 * rawContentType: raw 的类型标签，与 message-store/types.ts 的 RawContentType 对齐。
 *   每个 Runtime 必须提供，sink 直接使用不做 fallback。
 */
export interface RuntimeOutput {
  raw: unknown
  normalized: SDKMessage[]
  rawContentType: RawContentType
}

// ─── Prompt 输入/输出类型 ───────────────────────────────────────

/**
 * 中性输入类型——不再是 Claude 的 SDKUserMessage。
 * text 是 consumeEvents 格式化后的批量提示词文本。
 */
export interface RuntimeInput {
  text: string
  /** 输入标识（命名空间化）：event 批 `evt:<maxEventId>`；合成批 `syn:<n>`。禁止裸 id。 */
  inputId: string
}

/**
 * prompt() 返回结果。`accepted` 只表示「已被接受」，不代表「已被消费」；
 * 消费回执由 adapter 产 raw control fact `InputConsumed(inputId)` 给出，框架据此提交水位。
 * `dropped`/`failed` fail-closed（markSessionFailed，不提交水位）。
 */
export type PromptResult =
  | { disposition: 'accepted' }
  | { disposition: 'dropped'; reason: 'session-closing' | 'session-dead' }
  | { disposition: 'failed'; reason: string }

export interface RuntimeSessionCloseContext {
  /** 失败收口：本次关闭由运行期错误触发。终态必须是 dead，code/message 用这里的根因。 */
  failure?: { code: string; message: string }
  closeInfo?: {
    closeCause: string
    status: string
    lastActiveAt: number
    lastTurnAt?: number
    lastRuntimeOutputAt: number
  }
  details?: Record<string, unknown>
}

/**
 * interrupt() 的收口结果。
 *
 * settled=true：本轮已经（或会在适配器内部）收口，Session 可以继续使用。
 * settled=false：适配器在自身预算内无法停止当前 turn（例如原生取消要等下一个
 *   provider 数据块才生效）。调用方必须用正常 close 结束整个 Session：重启进程是
 *   释放原生请求的唯一方式，保留 Session 会让下一条消息被卡住的请求挡住或与之重叠。
 */
export interface InterruptOutcome {
  settled: boolean
}

/**
 * interrupt() 的调用场景。
 *
 * forClose=true 表示这次中断来自 Session 关闭流程：调用方紧接着就会 close 掉
 * 整个 Session，所以适配器不必为了「让中断一定落地」而在原地等待。CodeBuddy
 * 需要这类区分——它在 turn 刚起步时中断会被 CLI 静默丢弃，只能等 assistant
 * 内容就绪（观测约 6.6s）再发；关闭路径等不起这段时间，应直接交给 close 收口。
 */
export interface InterruptOptions {
  forClose?: boolean
}

/**
 * Daemon 编排 Runtime Session 所需的最小控制面。
 *
 * 它有意不暴露输出流或 Runtime/进程内部状态：local 实现通过组合
 * IRuntimeSession 消费 messages()；未来 Worker 实现则通过组合控制 HTTP client。
 */
export interface RuntimeSessionHandle {
  /** Runtime 自己使用的会话 ID；由 factory 持久化到 sessions.runtimeSessionId。 */
  readonly runtimeSessionId: string
  prompt(input: RuntimeInput): Promise<PromptResult>
  interrupt(): Promise<void>
  close(context?: RuntimeSessionCloseContext): Promise<void>
  /** cgroup cleanup outcome, when this runtime is resource-scoped. */
  getCleanupOutcome?(): ScopeCleanupOutcome | undefined
  getContextUsage?(): Promise<RuntimeContextUsageResult>
  getRuntimeInfo?(): Promise<SessionRuntimeInfo>
}

// ─── IRuntimeSession ────────────────────────────────────────────

export interface IRuntimeSession {
  /** SDK 层面的 session ID */
  readonly sessionId: number
  /** Runtime 自己使用的会话 ID；由 factory 持久化到 sessions.runtimeSessionId。 */
  readonly runtimeSessionId: string

  /**
   * 提交一条输入。只回答「接受 / 拒绝」；「怎么执行」（何时起 turn、是否 steer）由适配器
   * 内部状态决定，并在**真实取队/送达点**产 `InputConsumed(inputId)` 消费回执：
   *  - closing / dead → 返回 dropped（不抛异常）
   *  - 原生调用失败 → 返回 failed
   *  - 其余 → accepted（消费回执走 raw control fact，异步给框架）
   */
  prompt(input: RuntimeInput): Promise<PromptResult>

  /**
   * 持久输出流（跨 turn，整个 session 生命周期）。
   *
   * 调用方通过 for-await 消费，持续产出 RuntimeOutput 直到 session 关闭或死亡。
   */
  messages(): AsyncIterable<RuntimeOutput>

  /** 中断当前 turn；返回 settled=false 时调用方必须正常结束 Session（见 InterruptOutcome）。 */
  interrupt(options?: InterruptOptions): Promise<InterruptOutcome>

  /** 关闭 session，释放资源 */
  close(): Promise<void>

  /** cgroup cleanup outcome, when this runtime is resource-scoped. */
  getCleanupOutcome?(): ScopeCleanupOutcome | undefined

  /**
   * 获取当前上下文窗口用量（可选扩展能力）。
   *
   * 各 Runtime 负责把 SDK 原始数据适配为统一的 RuntimeContextUsageResult：
   * - Claude/QwenCode: 返回 SDK 原生 getContextUsage() 数据，level='full'
   * - Codex: 缓存 app-server 的 thread/tokenUsage/updated，level='full'
   * - KimiCode: 映射 ACP usage_update，level='basic'
   * - Pi: 读取 RPC get_session_stats 的 contextUsage，level='basic'
   * - 其他 Runtime: 不实现此方法即可（LongLivedSession 鸭子兜底返回 unavailable）
   */
  getContextUsage?(): Promise<RuntimeContextUsageResult>
  getRuntimeInfo?(): Promise<SessionRuntimeInfo>
}

export interface RuntimeSessionOptions {
  /** DB sessions.id — daemon 预生成的 UUID */
  sessionId: number
  /** 工作目录 */
  workdir: string
  /** Agent ID */
  agentId: number
  /** 当前 session 所属 Task ID（通过 Worker bootstrap config 传递） */
  taskId: number
  /** Agent 上下文（身份 + Repo 信息），用于构建系统提示词 */
  agentContext?: AgentContext
  /** Provider 环境变量（API key、base URL、model 等，opaque 配置袋） */
  providerEnv: Record<string, string>
  /** Model Provider 的唯一 ID，用于 runtime 隔离 provider 级本地资源。 */
  modelProviderId?: number
  /** 已持久化的 Runtime 会话 ID，用于恢复。 */
  runtimeSessionId?: string
  /** SDK resume 信号，由上层按是否已有持久化的 runtime 会话计算后传入。
   *  true → resume 已有 session；false → 新建。 */
  isResume: boolean
  /** 资源管控 scope（框架注入，Runtime 用 attachPid 挂根进程） */
  resourceScope?: import('../resources/interface').RuntimeResourceScope
}

export interface AgentContext {
  agent: { id: number; name: string; description: string }
  repo: {
    id: number
    repoType: string
    gitUrl: string | null
    branch: string
    description: string | null
    subdirectory: string | null
    localPath: string | null
  } | null
  /** 当前任务 ID，用于锚定 Agent 分身所在的任务 */
  taskId: number
}
