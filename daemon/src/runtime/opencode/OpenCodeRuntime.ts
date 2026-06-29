/**
 * OpenCodeRuntime — IRuntime 的 OpenCode 实现
 *
 * 通过 @opencode-ai/sdk 接入 OpenCode，支持：
 * - 自动启动 OpenCode server（createOpencodeServer）
 * - 连接已有实例（OPENCODE_BASE_URL）
 *
 * createSession() 流程：
 * 1. 获取或创建 OpenCode server
 * 2. 创建 client
 * 3. 创建 session
 * 4. 持久化 runtime_session_id（OpenCode session ID）
 * 5. 返回 OpenCodeRuntimeSession
 */

import { BIN_DIR } from '../../services/exec-utils'
import type { IRuntime, IRuntimeSession, RuntimeSessionOptions } from '../interface'
import { OpenCodeRuntimeSession } from './OpenCodeRuntimeSession'

/** OpenCode server 实例（自动启动时需要 close） */
interface OpenCodeServerInstance {
  url: string
  close(): void
}

/** OpenCodeRuntime 初始化参数 */
export interface OpenCodeRuntimeInit {
  /** 已有实例的 base URL（不自动启动 server） */
  baseUrl?: string
  /** session 创建后回调（持久化 runtime_session_id） */
  onSessionReady?: (sessionId: string) => void
}

export class OpenCodeRuntime implements IRuntime {
  readonly id = 'opencode'
  readonly name = 'OpenCode'

  private readonly baseUrl?: string
  private readonly onSessionReady?: (sessionId: string) => void
  private serverInstance: OpenCodeServerInstance | null = null

  constructor(init?: OpenCodeRuntimeInit) {
    this.baseUrl = init?.baseUrl
    this.onSessionReady = init?.onSessionReady
  }

  async canResume(_sessionId: string, _workdir: string): Promise<boolean> {
    // OpenCode session 通过 extSessionId 复用，不需要特殊的 canResume 检查
    return false
  }

  async createSession(options: RuntimeSessionOptions): Promise<IRuntimeSession> {
    const { createOpencodeClient } = await import('@opencode-ai/sdk')

    // 获取 base URL（已有实例或自动启动）
    // 注入 agentId 和 PATH 到 process.env，让 OpenCode server 继承后 agent 内部的 beecodeai CLI 能识别调用者身份
    // （与 Claude agent-options.ts 对齐）
    // TODO: 并发竞态 — 多 session 同时 createSession 时，await createOpencodeServer() 让出事件循环期间
    //       process.env 可能被其他 session 覆盖，导致先 spawn 的 server 继承到错的 agentId。
    //       更稳方案：fork @opencode-ai/sdk 加 env 参数，或在 promptAsync 层注入。
    //       当前方案对自动启动模式可用，OPENCODE_BASE_URL 共享模式下 env 注入无效（server 已启动）。
    const prevAgentId = process.env.BEECODEAI_AGENT_ID
    const prevPath = process.env.PATH
    if (options.agentId) {
      process.env.BEECODEAI_AGENT_ID = options.agentId
    }
    process.env.PATH = `${BIN_DIR}:${process.env.PATH ?? ''}`
    let baseUrl: string
    try {
      baseUrl = await this.getOrCreateBaseUrl()
    } finally {
      // 恢复原值，避免影响其他 agent
      if (prevAgentId === undefined) {
        delete process.env.BEECODEAI_AGENT_ID
      } else {
        process.env.BEECODEAI_AGENT_ID = prevAgentId
      }
      if (prevPath !== undefined) {
        process.env.PATH = prevPath
      } else {
        delete process.env.PATH
      }
    }

    // 创建客户端（directory 必须在 client 级别设置，不能 per-request）
    const client = createOpencodeClient({ baseUrl, directory: options.workdir })

    // 创建或复用 session
    let opencodeSessionId: string
    if (options.extSessionId) {
      // 复用已有 session
      opencodeSessionId = options.extSessionId
    } else {
      // 创建新 session
      const session = await client.session.create({
        body: { title: `BeeCodeAI Session ${options.sessionId}` },
      })
      opencodeSessionId = session.data!.id
      this.onSessionReady?.(opencodeSessionId)
    }

    // 提取 agent/model 配置
    const agentName = options.providerEnv.OPENCODE_AGENT
    const modelStr = options.providerEnv.OPENCODE_MODEL
    let modelConfig: { providerID: string; modelID: string } | undefined
    if (modelStr) {
      const parts = modelStr.split('/')
      if (parts.length === 2) {
        modelConfig = { providerID: parts[0], modelID: parts[1] }
      }
    }

    return new OpenCodeRuntimeSession({
      sessionId: options.sessionId,
      opencodeSessionId,
      client,
      input: options.input,
      agentName,
      modelConfig,
      agentContext: options.agentContext,
      serverInstance: this.serverInstance,
    })
  }

  /**
   * 获取或创建 OpenCode server 的 base URL。
   *
   * 优先级：
   * 1. 构造时传入的 baseUrl（连接已有实例）
   * 2. 环境变量 OPENCODE_BASE_URL
   * 3. 自动启动 createOpencodeServer
   */
  private async getOrCreateBaseUrl(): Promise<string> {
    // 已有实例
    if (this.baseUrl) return this.baseUrl

    // 环境变量
    const envUrl = process.env.OPENCODE_BASE_URL
    if (envUrl) return envUrl

    // 自动启动
    if (!this.serverInstance) {
      const { createOpencodeServer } = await import('@opencode-ai/sdk')
      this.serverInstance = await createOpencodeServer({
        hostname: '127.0.0.1',
        port: 0,
        timeout: 15000,
      })
    }

    return this.serverInstance.url
  }
}
