import { resolveProviderModelInfo } from '../../services/model-utils'
import {
  buildOpencodeProviderFromEnv,
  createPerSessionServer,
  type ServerInstance,
} from '../../services/opencode-server'
import { buildBeecodeaiContextEnv } from '../../services/session-path'
import { OpenCodeRuntimeSession } from '../opencode/OpenCodeRuntimeSession.bridge'
import { RuntimeWorkerResumeInvalidError, type WorkerStartConfig } from '../worker/worker-protocol'

/** Loaded only after the managed Worker is attached and has received its bootstrap config. */
export async function createMimoWorkerSession(
  config: WorkerStartConfig,
): Promise<OpenCodeRuntimeSession> {
  const providerEnv = config.providerEnv
  if (!providerEnv) throw new Error('MiMo Worker start config is missing providerEnv')
  const providerID = providerEnv.OPENCODE_PROVIDER_ID
  if (!providerID) throw new Error('Missing OPENCODE_PROVIDER_ID in providerEnv')

  const providerConfig = buildOpencodeProviderFromEnv(providerID, providerEnv)
  if (!providerConfig) throw new Error(`Failed to build provider config for "${providerID}"`)

  let server: ServerInstance | undefined
  try {
    server = await createPerSessionServer('mimo', [providerConfig], {
      cwd: config.workdir,
      contextEnv: buildBeecodeaiContextEnv({ agentId: config.agentId, taskId: config.taskId }),
    })
    const { createOpencodeClient } = await import('@opencode-ai/sdk')
    const client = createOpencodeClient({ baseUrl: server.url, directory: config.workdir })

    let opencodeSessionId: string | undefined
    if (config.runtimeSessionId) {
      try {
        const resumed = await client.session.get({
          path: { id: config.runtimeSessionId },
          throwOnError: true,
        })
        opencodeSessionId = resumed.data?.id
        if (!opencodeSessionId) throw new Error('MiMo V1 session.get returned no session ID')
      } catch (error) {
        if (isMimoSessionNotFound(error)) {
          throw new RuntimeWorkerResumeInvalidError(
            'not_found',
            error instanceof Error ? error.message : String(error),
            error,
          )
        }
        throw error
      }
    }

    if (!opencodeSessionId) {
      const created = await client.session.create({
        body: { title: `BeeCodeAI Session ${config.sessionId}` },
        throwOnError: true,
      })
      opencodeSessionId = created.data?.id
      if (!opencodeSessionId) throw new Error('MiMo V1 session.create returned no session ID')
    }

    const info = resolveProviderModelInfo(providerEnv)
    return new OpenCodeRuntimeSession({
      sessionId: config.sessionId,
      opencodeSessionId,
      client,
      agentName: providerEnv.OPENCODE_AGENT,
      modelConfig: info ? { providerID, modelID: info.modelID } : undefined,
      systemPrompt: config.systemPrompt,
      serverInstance: server,
    })
  } catch (error) {
    const errors: unknown[] = [error]
    try {
      server?.close()
    } catch (cleanupError) {
      errors.push(cleanupError)
    }
    if (errors.length === 1) throw error
    throw new AggregateError(errors, 'MiMo V1 Worker startup cleanup failed')
  }
}

function isMimoSessionNotFound(error: unknown): boolean {
  if (!(error instanceof Error) || !error.cause || typeof error.cause !== 'object') return false
  const cause = error.cause as { status?: unknown; body?: unknown }
  if (cause.status !== 404 || !cause.body || typeof cause.body !== 'object') return false
  return (cause.body as { name?: unknown }).name === 'NotFoundError'
}
