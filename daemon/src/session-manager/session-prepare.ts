import {
  classifyServerResourceError,
  materializeResource,
  type ResourceFailureReason,
  ResourceMaterializationError,
} from './resource-materialization'
import type {
  CredentialMaterialization,
  ExecutionContext,
  ProviderMaterialization,
  SessionServerClient,
} from './server-client'
import type { EnsureSessionRequest, PreparedRuntime } from './session-manager'

export interface SessionMaterialization {
  context: ExecutionContext
  credentials: CredentialMaterialization[]
  credentialFailures: ReadonlyMap<number, ResourceFailureReason>
  repoPreparationWarning?: string
  provider: ProviderMaterialization | null
}

export interface SessionPrepareOptions<TPreflight = void> {
  preflight?(request: EnsureSessionRequest, signal: AbortSignal): Promise<TPreflight> | TPreflight
  server: Pick<
    SessionServerClient,
    'getExecutionContext' | 'materializeCredential' | 'materializeProvider'
  >
  rollback(sessionId: number): Promise<void>
  cleanupCredential?(sessionId: number, credentialId: number): Promise<void>
  materialize(
    request: EnsureSessionRequest,
    credential: CredentialMaterialization,
    signal: AbortSignal,
  ): Promise<void>
  openRuntime(
    request: EnsureSessionRequest,
    materialization: SessionMaterialization,
    signal: AbortSignal,
    preflight: TPreflight,
  ): Promise<PreparedRuntime>
}

function throwIfAborted(signal: AbortSignal): void {
  if (signal.aborted) throw new DOMException('Session preparation aborted', 'AbortError')
}

async function materializeRequiredResource<T>(
  operation: () => Promise<T>,
  signal: AbortSignal,
): Promise<T> {
  const result = await materializeResource(
    async () => {
      try {
        return await operation()
      } catch (error) {
        throw classifyServerResourceError(error)
      }
    },
    { signal },
  )
  if (result.status === 'failed') throw new ResourceMaterializationError(result.reason, false)
  return result.value
}

export function createSessionPrepare<TPreflight = void>(
  options: SessionPrepareOptions<TPreflight>,
): (request: EnsureSessionRequest, signal: AbortSignal) => Promise<PreparedRuntime> {
  return async (request, signal) => {
    let materializationStarted = false
    try {
      throwIfAborted(signal)
      const preflight = options.preflight ? await options.preflight(request, signal) : undefined
      throwIfAborted(signal)
      const context = await materializeRequiredResource(
        () => options.server.getExecutionContext(request),
        signal,
      )
      throwIfAborted(signal)

      const credentialIds = [
        ...context.task.credentialIds,
        ...context.repo.credentialIds,
        ...context.referencedRepos.flatMap((repo) => repo.credentialIds),
      ].filter((credentialId, index, all) => all.indexOf(credentialId) === index)
      const credentials: CredentialMaterialization[] = []
      const credentialFailures = new Map<number, ResourceFailureReason>()
      for (const credentialId of credentialIds) {
        const fetched = await materializeResource(
          async () => {
            try {
              return await options.server.materializeCredential(request.sessionId, credentialId)
            } catch (error) {
              throw classifyServerResourceError(error)
            }
          },
          { signal },
        )
        throwIfAborted(signal)
        if (fetched.status === 'failed') {
          credentialFailures.set(credentialId, fetched.reason)
          continue
        }
        try {
          materializationStarted = true
          await options.materialize(request, fetched.value, signal)
        } catch (error) {
          if (error instanceof DOMException && error.name === 'AbortError') throw error
          await options.cleanupCredential?.(request.sessionId, credentialId)
          credentialFailures.set(credentialId, 'local_write_failed')
          continue
        }
        throwIfAborted(signal)
        credentials.push(fetched.value)
      }

      const providerId = context.agent.providerId
      const provider = providerId
        ? await materializeRequiredResource(
            () => options.server.materializeProvider(request.sessionId, providerId),
            signal,
          )
        : null
      throwIfAborted(signal)
      return await options.openRuntime(
        request,
        { context, credentials, credentialFailures, provider },
        signal,
        preflight as TPreflight,
      )
    } catch (error) {
      if (!materializationStarted) throw error
      try {
        await options.rollback(request.sessionId)
      } catch (rollbackError) {
        throw new AggregateError(
          [error, rollbackError],
          `session materialization failed for ${request.sessionId}; rollback also failed`,
        )
      }
      throw error
    }
  }
}
