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
  provider: ProviderMaterialization
}

export interface SessionPrepareOptions {
  server: Pick<
    SessionServerClient,
    'getExecutionContext' | 'materializeCredential' | 'materializeProvider'
  >
  rollback(sessionId: string): Promise<void>
  materialize(
    request: EnsureSessionRequest,
    credential: CredentialMaterialization,
    signal: AbortSignal,
  ): Promise<void>
  openRuntime(
    request: EnsureSessionRequest,
    materialization: SessionMaterialization,
    signal: AbortSignal,
  ): Promise<PreparedRuntime>
}

function throwIfAborted(signal: AbortSignal): void {
  if (signal.aborted) throw new DOMException('Session preparation aborted', 'AbortError')
}

export function createSessionPrepare(
  options: SessionPrepareOptions,
): (request: EnsureSessionRequest, signal: AbortSignal) => Promise<PreparedRuntime> {
  return async (request, signal) => {
    let materializationStarted = false
    try {
      throwIfAborted(signal)
      const context = await options.server.getExecutionContext(request)
      throwIfAborted(signal)

      const credentials: CredentialMaterialization[] = []
      for (const credentialId of context.task.credential_ids) {
        const credential = await options.server.materializeCredential(
          request.session_id,
          credentialId,
        )
        throwIfAborted(signal)
        materializationStarted = true
        await options.materialize(request, credential, signal)
        throwIfAborted(signal)
        credentials.push(credential)
      }

      const provider = await options.server.materializeProvider(
        request.session_id,
        context.agent.provider_id,
      )
      throwIfAborted(signal)
      return await options.openRuntime(request, { context, credentials, provider }, signal)
    } catch (error) {
      if (!materializationStarted) throw error
      try {
        await options.rollback(request.session_id)
      } catch (rollbackError) {
        throw new AggregateError(
          [error, rollbackError],
          `session materialization failed for ${request.session_id}; rollback also failed`,
        )
      }
      throw error
    }
  }
}
