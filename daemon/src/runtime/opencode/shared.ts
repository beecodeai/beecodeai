/**
 * OpenCode 协议家族共享 helper — OpenCode / MiMo / Kilo 共用
 *
 * per-session server: 每个 session 启动独立 server 进程，生命周期绑定 session。
 * OpenCode session 数据持久化在磁盘（opencode.db），新 server 可读取旧 session。
 * OpenCodeRuntime 和 MimoRuntime 都是薄壳，委托本文件的函数。
 */

import { getAgent } from '../../db/agents'
import { getDatabase } from '../../db/database'
import { getModelProvider } from '../../db/model-providers'
import { getSession } from '../../db/sessions'
import { resolveProviderModelInfo } from '../../services/model-utils'
import {
  buildOpencodeProviderFromEnv,
  createPerSessionServer,
} from '../../services/opencode-server'
import type { IRuntimeSession, RuntimeSessionOptions } from '../interface'
import { OpenCodeRuntimeSession } from './OpenCodeRuntimeSession'

/**
 * 检查 OpenCode session 是否可恢复。
 *
 * 从 DB 取 runtime_session_id → 临时启动 per-session server →
 * session.get(id) 验证 → close 临时 server → 返回 true/false。
 * 失败（session 不存在 / server 启动失败）返回 false，不泄漏进程。
 *
 * @param serveCommand — CLI 命令名（'opencode' | 'mimo'）
 * @param daemonSessionId — daemon 的 sessions.id
 */
export async function canResumeOpencodeSession(
  serveCommand: string,
  daemonSessionId: string,
): Promise<boolean> {
  try {
    const db = getDatabase()
    const sessionRow = getSession(db, daemonSessionId)
    if (!sessionRow?.runtime_session_id) return false

    // 获取 agent 的 provider 配置（启动 per-session server 需要）
    const agent = getAgent(db, sessionRow.agent_id)
    if (!agent?.provider_id) return false

    const provider = getModelProvider(db, agent.provider_id)
    if (!provider) return false

    const providerConfig = buildOpencodeProviderFromEnv(agent.provider_id, provider.env)
    if (!providerConfig) return false

    // 临时启动 per-session server，验证 session 是否存在
    const server = await createPerSessionServer(serveCommand, [providerConfig])
    try {
      const { createOpencodeClient } = await import('@opencode-ai/sdk')
      const client = createOpencodeClient({
        baseUrl: server.url,
        directory: sessionRow.workdir,
      })
      await client.session.get({ path: { id: sessionRow.runtime_session_id } })
      return true
    } finally {
      server.close() // 临时 server 立即关闭，不泄漏
    }
  } catch {
    return false
  }
}

/**
 * 创建 OpenCode 兼容 session（OpenCode / MiMo / Kilo 共用）。
 *
 * 每 session 启动独立 server，只注入当前 agent 的 provider。
 * Server 实例传给 OpenCodeRuntimeSession.serverInstance，session close 时自动清理。
 *
 * @param serveCommand — CLI 命令名（'opencode' | 'mimo' | 'kilo'）
 * @param options — RuntimeSessionOptions
 */
export async function createOpencodeCompatibleSession(
  serveCommand: string,
  options: RuntimeSessionOptions,
): Promise<IRuntimeSession> {
  // 构建当前 agent 的单 provider 配置
  const providerID = options.providerEnv.OPENCODE_PROVIDER_ID
  if (!providerID) {
    throw new Error('Missing OPENCODE_PROVIDER_ID in providerEnv')
  }

  const providerConfig = buildOpencodeProviderFromEnv(providerID, options.providerEnv)
  if (!providerConfig) {
    throw new Error(
      `Failed to build provider config for "${providerID}": no valid API key/model found in env`,
    )
  }

  // 启动 per-session server（只配当前 agent 一个 provider）
  let server: { url: string; pid?: number; close(): void }
  try {
    server = await createPerSessionServer(serveCommand, [providerConfig])
  } catch (err) {
    throw new Error(
      `Failed to start per-session "${serveCommand}" server: ${err instanceof Error ? err.message : String(err)}`,
    )
  }

  // 将 server 进程 PID 挂入 session cgroup（资源管控）
  // fail-closed：pid 缺失或 attach 失败都必须 close server 并抛错
  if (options.resourceScope) {
    if (!server.pid) {
      server.close()
      throw new Error(
        `Server "${serveCommand}" started but PID missing (required by resource scope)`,
      )
    }
    try {
      await options.resourceScope.attachPid(server.pid)
    } catch (err) {
      server.close()
      throw new Error(
        `Failed to attach server PID ${server.pid} to resource scope: ${err instanceof Error ? err.message : String(err)}`,
      )
    }
  }

  // 创建 client（指向 per-session server）
  let client: ReturnType<typeof import('@opencode-ai/sdk').createOpencodeClient>
  try {
    const { createOpencodeClient } = await import('@opencode-ai/sdk')
    client = createOpencodeClient({
      baseUrl: server.url,
      directory: options.workdir,
    })
  } catch (err) {
    // client 创建失败 → 关闭 server，防止进程泄漏
    server.close()
    throw err
  }

  // 创建或复用 opencode session
  let opencodeSessionId: string
  try {
    if (options.extSessionId) {
      opencodeSessionId = options.extSessionId
    } else {
      const session = await client.session.create({
        body: { title: `BeeCodeAI Session ${options.sessionId}` },
      })
      opencodeSessionId = session.data!.id
    }
  } catch (err) {
    // session 创建失败 → 关闭 server，防止进程泄漏
    server.close()
    throw err
  }

  // modelID 从共享函数解析（确保与 server 端 config 一致）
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
    // per-session server: session close/messages() finally 时自动关闭
    serverInstance: server,
  })
}
