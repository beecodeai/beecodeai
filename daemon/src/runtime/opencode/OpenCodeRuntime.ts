/**
 * OpenCodeRuntime — IRuntime 的 OpenCode 实现
 *
 * per-daemon 模式：daemon 启动时创建单例 opencode server（含所有 agent provider），
 * 每个 session 通过 client({ directory }) 指定工作目录。
 *
 * createSession() 流程：
 * 1. 用单例 serverUrl 创建 client（directory=session.workdir）
 * 2. 创建或复用 session
 * 3. 持久化 runtime_session_id
 * 4. 返回 OpenCodeRuntimeSession
 */

import { resolveProviderModelInfo } from '../../services/model-utils'
import type { IRuntime, IRuntimeSession, RuntimeSessionOptions } from '../interface'
import { OpenCodeRuntimeSession } from './OpenCodeRuntimeSession'

/** OpenCodeRuntime 初始化参数 */
export interface OpenCodeRuntimeInit {
  /** 单例 opencode server 的 URL */
  serverUrl: string
  /** session 创建后回调（持久化 runtime_session_id） */
  onSessionReady?: (sessionId: string) => void
}

export class OpenCodeRuntime implements IRuntime {
  readonly id = 'opencode'
  readonly name = 'OpenCode'

  private readonly serverUrl: string
  private readonly onSessionReady?: (sessionId: string) => void

  constructor(init: OpenCodeRuntimeInit) {
    this.serverUrl = init.serverUrl
    this.onSessionReady = init.onSessionReady
  }

  async canResume(_sessionId: string, _workdir: string): Promise<boolean> {
    return false
  }

  async createSession(options: RuntimeSessionOptions): Promise<IRuntimeSession> {
    const { createOpencodeClient } = await import('@opencode-ai/sdk')

    const client = createOpencodeClient({
      baseUrl: this.serverUrl,
      directory: options.workdir,
    })

    // 创建或复用 session
    let opencodeSessionId: string
    if (options.extSessionId) {
      opencodeSessionId = options.extSessionId
    } else {
      const session = await client.session.create({
        body: { title: `BeeCodeAI Session ${options.sessionId}` },
      })
      opencodeSessionId = session.data!.id
      this.onSessionReady?.(opencodeSessionId)
    }

    // providerID 由 session-lifecycle 注入（= agent.provider_id）
    const providerID = options.providerEnv.OPENCODE_PROVIDER_ID
    // modelID 从共享函数解析（确保与 server 端 buildOpencodeProviders 一致）
    const info = resolveProviderModelInfo(options.providerEnv)
    const modelConfig = providerID && info ? { providerID, modelID: info.modelID } : undefined

    // agent 名称
    const agentName = options.providerEnv.OPENCODE_AGENT

    return new OpenCodeRuntimeSession({
      sessionId: options.sessionId,
      opencodeSessionId,
      client,
      input: options.input,
      agentName,
      modelConfig,
      agentContext: options.agentContext,
    })
  }
}
