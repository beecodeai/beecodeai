/**
 * OpenCode 协议家族共享 helper — OpenCode / MiMo / Kilo 共用
 *
 * createSession() 和 canResume() 逻辑与 CLI 命令无关（opencode/mimo/kilo），
 * 差异仅在于 serveCommand → server URL 的映射，由 opencode-server.ts 管理。
 *
 * OpenCodeRuntime 和 MimoRuntime 都是薄壳，委托本文件的函数。
 */

import { getDatabase } from '../../db/database'
import { getSession } from '../../db/sessions'
import { resolveProviderModelInfo } from '../../services/model-utils'
import { getOpencodeServerUrl } from '../../services/opencode-server'
import type { IRuntimeSession, RuntimeSessionOptions } from '../interface'
import { OpenCodeRuntimeSession } from './OpenCodeRuntimeSession'

/**
 * 检查 session 是否可在 server 端恢复。
 *
 * 查 DB 取 runtime_session_id → 通过 server API 验证 session 是否存在。
 * daemon 重启后 server 内存清空 → 不可 resume。
 *
 * @param serveCommand — CLI 命令名（'opencode' | 'mimo' | 'kilo'）
 * @param daemonSessionId — daemon 的 sessions.id
 */
export async function canResumeOpencodeSession(
  serveCommand: string,
  daemonSessionId: string,
): Promise<boolean> {
  try {
    const db = getDatabase()
    const extSessionId = getSession(db, daemonSessionId)?.runtime_session_id
    if (!extSessionId) return false

    const serverUrl = await getOpencodeServerUrl(serveCommand)
    const { createOpencodeClient } = await import('@opencode-ai/sdk')
    const client = createOpencodeClient({ baseUrl: serverUrl })
    await client.session.get({ path: { id: extSessionId } })
    return true
  } catch {
    return false
  }
}

/**
 * 创建 OpenCode 兼容 session（OpenCode / MiMo / Kilo 共用）。
 *
 * @param serveCommand — CLI 命令名（'opencode' | 'mimo' | 'kilo'）
 * @param options — RuntimeSessionOptions
 */
export async function createOpencodeCompatibleSession(
  serveCommand: string,
  options: RuntimeSessionOptions,
): Promise<IRuntimeSession> {
  const serverUrl = await getOpencodeServerUrl(serveCommand)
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
