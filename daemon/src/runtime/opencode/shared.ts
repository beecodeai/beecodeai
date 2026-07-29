/** MiMo's local V1 bridge. OpenCode V2 ownership lives exclusively in its Worker adapter. */

import { resolveProviderModelInfo } from '../../services/model-utils'
import {
  buildOpencodeProviderFromEnv,
  createPerSessionServer,
} from '../../services/opencode-server'
import { buildBeecodeaiContextEnv } from '../../services/session-path'
import type { IRuntimeSession, RuntimeSessionOptions } from '../interface'

export async function canResumeMimoSession(runtimeSessionId: string): Promise<boolean> {
  return runtimeSessionId.length > 0
}

export async function createMimoSession(options: RuntimeSessionOptions): Promise<IRuntimeSession> {
  const providerID = options.providerEnv.OPENCODE_PROVIDER_ID
  if (!providerID) throw new Error('Missing OPENCODE_PROVIDER_ID in providerEnv')
  const providerConfig = buildOpencodeProviderFromEnv(providerID, options.providerEnv)
  if (!providerConfig) throw new Error(`Failed to build provider config for "${providerID}"`)

  const server = await createPerSessionServer('mimo', [providerConfig], {
    ...(options.resourceScope
      ? { onSpawn: async (pid: number) => options.resourceScope!.attachPid(pid) }
      : {}),
    contextEnv: buildBeecodeaiContextEnv({ agentId: options.agentId, taskId: options.taskId }),
  })
  try {
    const { createOpencodeClient } = await import('@opencode-ai/sdk')
    const client = createOpencodeClient({ baseUrl: server.url, directory: options.workdir })
    let opencodeSessionId: string
    if (options.runtimeSessionId) {
      opencodeSessionId = options.runtimeSessionId
    } else {
      const session = await client.session.create({
        body: { title: `BeeCodeAI Session ${options.sessionId}` },
      })
      opencodeSessionId = session.data!.id
    }
    const info = resolveProviderModelInfo(options.providerEnv)
    const { OpenCodeRuntimeSession } = await import('./OpenCodeRuntimeSession.bridge')
    return new OpenCodeRuntimeSession({
      sessionId: options.sessionId,
      opencodeSessionId,
      client,
      agentName: options.providerEnv.OPENCODE_AGENT,
      modelConfig: providerID && info ? { providerID, modelID: info.modelID } : undefined,
      agentContext: options.agentContext,
      serverInstance: server,
    })
  } catch (error) {
    server.close()
    throw error
  }
}
