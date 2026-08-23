import type { OpencodeClient } from '@opencode-ai/sdk/v2/client'
import { resolveProviderModelInfo } from '../../services/model-utils'
import {
  buildOpencodeProviderFromEnv,
  cleanupV2ConfigDir,
  createPerSessionServer,
  createV2ConfigDir,
  getV2AgentName,
} from '../../services/opencode-server'
import { resolveExternalProduct } from '../external-product'
import {
  type ResolvedWorkerConfig,
  RuntimeWorkerResumeInvalidError,
} from '../worker/worker-protocol'
import { OpenCodeRuntimeSession } from './OpenCodeRuntimeSession'
import { verifyOpenCodeProjectCurrent } from './project-contract'

/** Loaded only after the managed Worker receives its bootstrap config. */
export async function createOpenCodeWorkerSession(
  config: ResolvedWorkerConfig,
): Promise<OpenCodeRuntimeSession> {
  const providerEnv = config.providerEnv
  if (!providerEnv) throw new Error('OpenCode Worker start config is missing providerEnv')
  const providerID = config.modelProviderId
  if (!providerID) throw new Error('OpenCode Worker start config is missing modelProviderId')

  const providerConfig = buildOpencodeProviderFromEnv(providerID, providerEnv)
  if (!providerConfig) throw new Error(`Failed to build provider config for "${providerID}"`)

  const product = await resolveExternalProduct('opencode')
  if (!product)
    throw new Error('OpenCode is unavailable: opencode is not installed or could not be started')

  const v2ConfigDir = config.opencodeConfigDir
  if (!v2ConfigDir) throw new Error('OpenCode Worker start config is missing opencodeConfigDir')
  let server: { url: string; close(): void } | undefined
  try {
    createV2ConfigDir(v2ConfigDir, [providerConfig], config.systemPrompt)
    server = await createPerSessionServer('opencode', [providerConfig], {
      v2ConfigDir,
      cwd: config.workdir,
      executable: product.executable,
    })
    const { createOpencodeClient } = await import('@opencode-ai/sdk/v2/client')
    const client = createOpencodeClient({ baseUrl: server.url, directory: config.workdir })
    const currentProject = await client.project.current(
      { directory: config.workdir },
      { throwOnError: true },
    )
    await verifyOpenCodeProjectCurrent(currentProject.data, config.workdir)

    let opencodeSessionId: string | undefined
    let eventsAfter: string | undefined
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
        eventsAfter = await latestSessionEventSequence(client, opencodeSessionId)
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
          model: info ? { id: info.modelID, providerID: String(providerID) } : undefined,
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
      eventsAfter,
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
      cleanupV2ConfigDir(v2ConfigDir)
    } catch (cleanupError) {
      errors.push(cleanupError)
    }
    if (errors.length === 1) throw error
    throw new AggregateError(errors, 'OpenCode V2 Worker startup cleanup failed')
  }
}

async function latestSessionEventSequence(
  client: OpencodeClient,
  sessionID: string,
): Promise<string | undefined> {
  let after: number | undefined
  while (true) {
    const response = await client.v2.session.history(
      { sessionID, limit: 100, ...(after === undefined ? {} : { after }) },
      { throwOnError: true },
    )
    const page = response.data
    const events = page?.data ?? []
    const latest = events.at(-1)?.durable?.seq
    if (events.length > 0 && latest === undefined) {
      throw new Error('OpenCode V2 session history returned an event without a durable sequence')
    }
    if (!page?.hasMore) {
      const sequence = latest ?? after
      return sequence === undefined ? undefined : String(sequence)
    }
    if (latest === undefined) {
      throw new Error('OpenCode V2 session history pagination did not advance')
    }
    after = latest
  }
}

function isOpenCodeSessionNotFound(error: unknown): boolean {
  if (!(error instanceof Error) || !error.cause || typeof error.cause !== 'object') return false
  const cause = error.cause as { status?: unknown; body?: unknown }
  if (cause.status !== 404 || !cause.body || typeof cause.body !== 'object') return false
  return (cause.body as { _tag?: unknown })._tag === 'SessionNotFoundError'
}
