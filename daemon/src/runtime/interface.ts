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
 * Claude 深度能力（setModel/setMcpServers/reloadPlugins 等）不进通用接口，
 * 外部通过 session instanceof ClaudeRuntimeSession 判断并直接访问扩展方法。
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
