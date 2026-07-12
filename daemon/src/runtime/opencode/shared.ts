/**
 * OpenCode 协议家族共享 helper — OpenCode / MiMo / Kilo 共用
 *
 * per-session server: 每个 session 启动独立 server 进程，生命周期绑定 session。
 *
 * - opencode: 纯 V2 路径（V2 client + config dir + delivery:'steer' 支持）
 * - mimo/kilo: V1 bridge（保留当前行为，临时兼容）
 */

import { getDatabase } from '../../db/database'
import { getSession } from '../../db/sessions'
import { resolveProviderModelInfo } from '../../services/model-utils'
import {
  buildOpencodeProviderFromEnv,
  cleanupV2ConfigDir,
  createPerSessionServer,
  createV2ConfigDir,
  getV2AgentName,
} from '../../services/opencode-server'
import { buildBeecodeaiContextEnv } from '../../services/session-path'
import { buildSystemPrompt } from '../../services/system-prompt'
import type { IRuntimeSession, RuntimeSessionOptions } from '../interface'
import { OpenCodeRuntimeSession } from './OpenCodeRuntimeSession'

export async function canResumeOpencodeSession(daemonSessionId: string): Promise<boolean> {
  try {
    const db = getDatabase()
    const sessionRow = getSession(db, daemonSessionId)
    if (!sessionRow?.runtime_session_id) return false
    if (sessionRow.ended_reason === 'abandoned') return false
    return true
  } catch {
    return false
  }
}

export async function createOpencodeCompatibleSession(
  serveCommand: string,
  options: RuntimeSessionOptions,
): Promise<IRuntimeSession> {
  const providerID = options.providerEnv.OPENCODE_PROVIDER_ID
  if (!providerID) throw new Error('Missing OPENCODE_PROVIDER_ID in providerEnv')

  const providerConfig = buildOpencodeProviderFromEnv(providerID, options.providerEnv)
  if (!providerConfig) throw new Error(`Failed to build provider config for "${providerID}"`)

  const isV2 = serveCommand === 'opencode'
  let v2ConfigDir: string | undefined

  if (isV2) {
    const systemPrompt = options.agentContext ? buildSystemPrompt(options.agentContext) : undefined
    v2ConfigDir = createV2ConfigDir(options.sessionId, [providerConfig], systemPrompt)
  }

  const contextEnv = buildBeecodeaiContextEnv({
    agentId: options.agentId,
    taskId: options.taskId,
  })

  const serverOptions = {
    ...(options.resourceScope
      ? {
          onSpawn: async (pid: number) => {
            await options.resourceScope!.attachPid(pid)
          },
        }
      : {}),
    v2ConfigDir,
    contextEnv,
  }

  let server: { url: string; pid?: number; close(): void }
  try {
    server = await createPerSessionServer(serveCommand, [providerConfig], serverOptions)
  } catch (err) {
    if (v2ConfigDir) cleanupV2ConfigDir(options.sessionId)
    const msg = err instanceof Error ? err.message : String(err)
    throw new Error(`Failed to start "${serveCommand}" server: ${msg}`)
  }

  try {
    if (isV2) {
      const { createOpencodeClient } = await import('@opencode-ai/sdk/v2/client')
      const client = createOpencodeClient({ baseUrl: server.url, directory: options.workdir })
      const info = resolveProviderModelInfo(options.providerEnv)
      const session = await client.v2.session.create({
        ...(options.extSessionId ? { id: options.extSessionId } : {}),
        agent: getV2AgentName(providerID),
        model: info ? { id: info.modelID, providerID } : undefined,
        location: { directory: options.workdir },
      })
      return new OpenCodeRuntimeSession({
        sessionId: options.sessionId,
        opencodeSessionId: session.data!.data!.id,
        client,
        v2ConfigDir,
        serverInstance: server,
      })
    }

    // V1 bridge (MiMo/Kilo)
    const { createOpencodeClient } = await import('@opencode-ai/sdk')
    const client = createOpencodeClient({ baseUrl: server.url, directory: options.workdir })
    let opencodeSessionId: string
    if (options.extSessionId) {
      opencodeSessionId = options.extSessionId
    } else {
      const session = await client.session.create({
        body: { title: `BeeCodeAI Session ${options.sessionId}` },
      })
      opencodeSessionId = session.data!.id
    }
    const info = resolveProviderModelInfo(options.providerEnv)
    const { OpenCodeRuntimeSession: LegacySession } = await import(
      './OpenCodeRuntimeSession.bridge'
    )
    return new LegacySession({
      sessionId: options.sessionId,
      opencodeSessionId,
      client,
      agentName: options.providerEnv.OPENCODE_AGENT,
      modelConfig: providerID && info ? { providerID, modelID: info.modelID } : undefined,
      agentContext: options.agentContext,
      serverInstance: server,
    })
  } catch (err) {
    server.close()
    if (v2ConfigDir) cleanupV2ConfigDir(options.sessionId)
    throw err
  }
}
