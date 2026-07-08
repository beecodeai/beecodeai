/**
 * OpenCode 协议家族共享 helper — OpenCode / MiMo / Kilo 共用
 *
 * per-session server: 每个 session 启动独立 server 进程，生命周期绑定 session。
 * OpenCodeRuntime 和 MimoRuntime 都是薄壳，委托本文件的函数。
 */

import { resolveProviderModelInfo } from '../../services/model-utils'
import {
  buildOpencodeProviderFromEnv,
  createPerSessionServer,
} from '../../services/opencode-server'
import type { IRuntimeSession, RuntimeSessionOptions } from '../interface'
import { OpenCodeRuntimeSession } from './OpenCodeRuntimeSession'

/**
 * per-session server 模式下，daemon 重启后 server 进程一定不存在，
 * 无法 resume。直接返回 false，不走任何 server 查询。
 *
 * @param _serveCommand — 保留参数兼容旧签名
 * @param _daemonSessionId — 保留参数兼容旧签名
 */
export async function canResumeOpencodeSession(
  _serveCommand: string,
  _daemonSessionId: string,
): Promise<boolean> {
  return false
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
  let server: { url: string; close(): void }
  try {
    server = await createPerSessionServer(serveCommand, [providerConfig])
  } catch (err) {
    throw new Error(
      `Failed to start per-session "${serveCommand}" server: ${err instanceof Error ? err.message : String(err)}`,
    )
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
    // session 创建失败 → 关闭 server 和 client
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
