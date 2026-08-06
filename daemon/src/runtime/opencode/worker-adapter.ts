import { resolveProviderModelInfo } from '../../services/model-utils'
import {
  buildOpencodeProviderFromEnv,
  cleanupV2ConfigDir,
  createPerSessionServer,
  createV2ConfigDir,
  getV2AgentName,
} from '../../services/opencode-server'
import { buildBeecodeaiContextEnv } from '../../services/session-path'
import { RuntimeWorkerResumeInvalidError, type WorkerStartConfig } from '../worker/worker-protocol'
import { OpenCodeRuntimeSession } from './OpenCodeRuntimeSession'

/** Loaded only after the managed Worker receives its bootstrap config. */
export async function createOpenCodeWorkerSession(
  config: WorkerStartConfig,
): Promise<OpenCodeRuntimeSession> {
  const providerEnv = config.providerEnv
  if (!providerEnv) throw new Error('OpenCode Worker start config is missing providerEnv')
  const providerID = providerEnv.OPENCODE_PROVIDER_ID
  if (!providerID) throw new Error('Missing OPENCODE_PROVIDER_ID in providerEnv')

  const providerConfig = buildOpencodeProviderFromEnv(providerID, providerEnv)
  if (!providerConfig) throw new Error(`Failed to build provider config for "${providerID}"`)

  let v2ConfigDir: string | undefined
  let server: { url: string; close(): void } | undefined
  try {
    v2ConfigDir = createV2ConfigDir(config.sessionId, [providerConfig], config.systemPrompt)
    server = await createPerSessionServer('opencode', [providerConfig], {
      v2ConfigDir,
      contextEnv: buildBeecodeaiContextEnv({ agentId: config.agentId, taskId: config.taskId }),
    })
    const { createOpencodeClient } = await import('@opencode-ai/sdk/v2/client')
    const client = createOpencodeClient({ baseUrl: server.url, directory: config.workdir })

    let opencodeSessionId: string | undefined
    if (config.runtimeSessionId) {
      try {
        const resumed = await client.v2.session.get(
          { sessionID: config.runtimeSessionId },
          { throwOnError: true },
        )
        opencodeSessionId = resumed.data?.data?.id
        if (!opencodeSessionId) {
          throw new Error('OpenCode V2 session.get returned no session ID')
        }
      } catch (error) {
        if (isOpenCodeSessionNotFound(error)) {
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
      const info = resolveProviderModelInfo(providerEnv)
      const created = await client.v2.session.create(
        {
          agent: getV2AgentName(providerID),
          model: info ? { id: info.modelID, providerID } : undefined,
          location: { directory: config.workdir },
        },
        { throwOnError: true },
      )
      opencodeSessionId = created.data?.data?.id
      if (!opencodeSessionId) {
        throw new Error('OpenCode V2 session.create returned no session ID')
      }
    }
    return new OpenCodeRuntimeSession({
      sessionId: config.sessionId,
      opencodeSessionId,
      client,
      v2ConfigDir,
      serverInstance: server,
    })
  } catch (error) {
    const errors: unknown[] = [error]
    try {
      server?.close()
    } catch (cleanupError) {
      errors.push(cleanupError)
    }
    try {
      cleanupV2ConfigDir(config.sessionId)
    } catch (cleanupError) {
      errors.push(cleanupError)
    }
    if (errors.length === 1) throw error
    throw new AggregateError(errors, 'OpenCode V2 Worker startup cleanup failed')
  }
}

function isOpenCodeSessionNotFound(error: unknown): boolean {
  if (!(error instanceof Error) || !error.cause || typeof error.cause !== 'object') return false
  const cause = error.cause as { status?: unknown; body?: unknown }
  if (cause.status !== 404 || !cause.body || typeof cause.body !== 'object') return false
  return (cause.body as { _tag?: unknown })._tag === 'SessionNotFoundError'
}
