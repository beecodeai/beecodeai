/**
 * OpenCodeRuntime — IRuntime 的 OpenCode 实现
 *
 * daemon 级单例，通过全局 opencode server（lazy 启动）工作。
 * session 创建时通过 client({ directory }) 指定工作目录。
 *
 * canResume() 通过 opencode server API 验证 session 是否真实存在，
 * 消除"daemon 重启后 DB runtime_session_id 残留但 server 已丢失"的盲信问题。
 */

import { getDatabase } from '../../db/database'
import { getSession } from '../../db/sessions'
import { resolveProviderModelInfo } from '../../services/model-utils'
import { getOpencodeServerUrl } from '../../services/opencode-server'
import type { IRuntime, IRuntimeSession, RuntimeSessionOptions } from '../interface'
import { OpenCodeRuntimeSession } from './OpenCodeRuntimeSession'

export class OpenCodeRuntime implements IRuntime {
  readonly id = 'opencode'
  readonly name = 'OpenCode'

  /**
   * 检查 session 是否可在 opencode server 端恢复。
   *
   * 查 DB 取 runtime_session_id → 通过 opencode server API 验证 session 是否存在。
   * daemon 重启后 server 内存清空，该调用会因 session 不存在而抛错 → 返回 false。
   */
  async canResume(daemonSessionId: string, _workdir: string): Promise<boolean> {
    try {
      const db = getDatabase()
      const extSessionId = getSession(db, daemonSessionId)?.runtime_session_id
      if (!extSessionId) return false

      const serverUrl = await getOpencodeServerUrl()
      const { createOpencodeClient } = await import('@opencode-ai/sdk')
      const client = createOpencodeClient({ baseUrl: serverUrl })
      await client.session.get({ path: { id: extSessionId } })
      return true
    } catch {
      return false
    }
  }

  async createSession(options: RuntimeSessionOptions): Promise<IRuntimeSession> {
    const serverUrl = await getOpencodeServerUrl()
    const { createOpencodeClient } = await import('@opencode-ai/sdk')

    const client = createOpencodeClient({
      baseUrl: serverUrl,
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
