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
  provider: ProviderMaterialization | null
}

export interface SessionPrepareOptions<TPreflight = void> {
  preflight?(request: EnsureSessionRequest, signal: AbortSignal): Promise<TPreflight> | TPreflight
  server: Pick<
    SessionServerClient,
    'getExecutionContext' | 'materializeCredential' | 'materializeProvider'
  >
  rollback(sessionId: number): Promise<void>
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

export function createSessionPrepare<TPreflight = void>(
  options: SessionPrepareOptions<TPreflight>,
): (request: EnsureSessionRequest, signal: AbortSignal) => Promise<PreparedRuntime> {
  return async (request, signal) => {
    let materializationStarted = false
    try {
      throwIfAborted(signal)
      const preflight = options.preflight ? await options.preflight(request, signal) : undefined
      throwIfAborted(signal)
      const context = await options.server.getExecutionContext(request)
      throwIfAborted(signal)

      const credentialIds = [
        ...context.task.credentialIds,
        ...context.repo.credentialIds,
        ...context.referencedRepos.flatMap((repo) => repo.credentialIds),
      ].filter((credentialId, index, all) => all.indexOf(credentialId) === index)
      const credentials: CredentialMaterialization[] = []
      for (const credentialId of credentialIds) {
        const credential = await options.server.materializeCredential(
          request.sessionId,
          credentialId,
        )
        throwIfAborted(signal)
        materializationStarted = true
        await options.materialize(request, credential, signal)
        throwIfAborted(signal)
        credentials.push(credential)
      }

      const provider = context.agent.providerId
        ? await options.server.materializeProvider(request.sessionId, context.agent.providerId)
        : null
      throwIfAborted(signal)
      return await options.openRuntime(
        request,
        { context, credentials, provider },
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
