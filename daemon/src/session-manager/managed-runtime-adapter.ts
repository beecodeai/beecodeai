import { join } from 'node:path'
import type { RuntimeResourceScope } from '../resources/interface'
import type { RuntimeSessionHandle } from '../runtime/interface'
import type { ManagedRuntimeType } from '../runtime/managed-runtime-manifest'
import type { AgentContext } from '../services/system-prompt'
import type { SessionRegistry } from '../session/registry'
import type { QueuedTaskEvent, TurnQueue } from '../session/turn-queue'
import type { EnsureSessionRequest, PreparedRuntime } from './session-manager'
import type { SessionMaterialization } from './session-prepare'

interface ManagedWorker {
  handle: { runtimeSessionId: string }
  messageStorePath: string
  activate(): Promise<void>
  abort(): Promise<void>
  warnings: string[]
}

interface ManagedRuntimeRegistry {
  registerPlaceholder(sessionId: string): unknown
  attachTurnQueue(sessionId: string): unknown
  openWorkerSession(args: {
    sessionId: string
    agentId: string
    taskId: string
    runtimeType: ManagedRuntimeType
    runtimeSession: ManagedWorker['handle']
    messageStorePath: string
  }): unknown
  discardOpeningSession(sessionId: string): void
  discardWorkerSetupSession(sessionId: string): void
  close(sessionId: string, options: { closeCause: string }): Promise<unknown>
  get(
    sessionId: string,
  ):
    | { status: string; turnQueue: TurnQueue<QueuedTaskEvent>; session: RuntimeSessionHandle }
    | undefined
}

export class ManagedRuntimeTerminatedError extends Error {
  constructor(readonly cause: unknown) {
    super('managed Runtime terminated while close failed', { cause })
    this.name = 'ManagedRuntimeTerminatedError'
  }
}

export interface OpenManagedRuntimeOptions {
  registry: ManagedRuntimeRegistry | SessionRegistry
  createWorker(options: {
    registry: SessionRegistry
    serverUrl: string
    scope: RuntimeResourceScope
    sessionId: string
    taskId: string
    agentId: string
    workdir: string
    context: AgentContext
    providerEnv: Record<string, string>
    modelProviderId: string
    runtimeSessionId: string | undefined
    runtimeType: ManagedRuntimeType
    onScopeCleanup(sessionId: string): void
  }): Promise<ManagedWorker>
  createScope(sessionId: string): Promise<RuntimeResourceScope>
  unregisterScope(sessionId: string): void
  setRuntimeSessionId(sessionId: string, runtimeSessionId: string): void
  startEventDriver(
    sessionId: string,
    turnQueue: TurnQueue<QueuedTaskEvent>,
    session: RuntimeSessionHandle,
  ): void
  request: EnsureSessionRequest
  serverUrl: string
  materialization: SessionMaterialization
  workdir: string
  runtimeSessionId: string | null
  signal: AbortSignal
  credentialRoot: string
}

function throwIfAborted(signal: AbortSignal): void {
  if (signal.aborted) throw new DOMException('Session preparation aborted', 'AbortError')
}

function toAgentContext(
  request: EnsureSessionRequest,
  materialization: SessionMaterialization,
  credentialRoot: string,
): AgentContext {
  const { context } = materialization
  return {
    agent: {
      id: context.agent.id,
      display_name: context.agent.display_name,
      description: context.agent.description,
    },
    repo: {
      id: context.repo.id,
      repo_type: context.repo.repo_type,
      git_url: context.repo.git_url,
      branch: context.repo.branch ?? '',
      description: context.repo.description,
      subdirectory: context.repo.subdirectory,
      local_path: context.repo.local_path,
    },
    taskId: context.task.id,
    agentMemory: [
      context.memories.map((memory) => memory.content).join('\n'),
      ...materialization.credentials.map(
        (credential) =>
          `Credential ${credential.credential_id}: env file ${join(credentialRoot, request.session_id, credential.credential_id, 'env')}; files directory ${join(credentialRoot, request.session_id, credential.credential_id)}`,
      ),
    ]
      .filter(Boolean)
      .join('\n'),
  }
}

export async function openManagedRuntime(
  options: OpenManagedRuntimeOptions,
): Promise<PreparedRuntime> {
  const sessionId = options.request.session_id
  const registry = options.registry as ManagedRuntimeRegistry
  throwIfAborted(options.signal)
  registry.registerPlaceholder(sessionId)
  registry.attachTurnQueue(sessionId)

  let worker: ManagedWorker | undefined
  let published = false
  try {
    const scope = await options.createScope(sessionId)
    throwIfAborted(options.signal)
    worker = await options.createWorker({
      registry: options.registry as SessionRegistry,
      serverUrl: options.serverUrl,
      scope,
      sessionId,
      taskId: options.request.task_id,
      agentId: options.request.agent_id,
      workdir: options.workdir,
      context: toAgentContext(options.request, options.materialization, options.credentialRoot),
      providerEnv: options.materialization.provider.env,
      modelProviderId: options.materialization.provider.provider_id,
      runtimeSessionId: options.runtimeSessionId ?? undefined,
      runtimeType: options.materialization.context.agent.runtime_type,
      onScopeCleanup: options.unregisterScope,
    })
    throwIfAborted(options.signal)
    await worker.activate()
    throwIfAborted(options.signal)
    registry.openWorkerSession({
      sessionId,
      agentId: options.request.agent_id,
      taskId: options.request.task_id,
      runtimeType: options.materialization.context.agent.runtime_type,
      runtimeSession: worker.handle,
      messageStorePath: worker.messageStorePath,
    })
    published = true
    const entry = registry.get(sessionId)
    if (!entry) throw new Error(`managed Runtime ${sessionId} was not published`)
    options.startEventDriver(sessionId, entry.turnQueue, entry.session)
    options.setRuntimeSessionId(sessionId, worker.handle.runtimeSessionId)
  } catch (error) {
    const cleanupErrors: unknown[] = []
    if (worker) {
      try {
        await worker.abort()
      } catch (caught) {
        cleanupErrors.push(caught)
      }
    }
    try {
      if (published) registry.discardWorkerSetupSession(sessionId)
      else registry.discardOpeningSession(sessionId)
    } catch (caught) {
      cleanupErrors.push(caught)
    }
    try {
      options.unregisterScope(sessionId)
    } catch (caught) {
      cleanupErrors.push(caught)
    }
    if (cleanupErrors.length > 0)
      throw new AggregateError(
        [error, ...cleanupErrors],
        `managed Runtime setup failed for session ${sessionId}; cleanup also failed`,
      )
    throw error
  }

  return {
    status: () => (registry.get(sessionId)?.status === 'turn-running' ? 'turn_running' : 'idle'),
    interrupt: async () => {
      const entry = registry.get(sessionId)
      if (!entry) throw new Error(`managed Runtime ${sessionId} is unavailable`)
      await entry.session.interrupt()
    },
    getContextUsage: async () => {
      const entry = registry.get(sessionId)
      if (!entry) throw new Error(`managed Runtime ${sessionId} is unavailable`)
      if (!entry.session.getContextUsage)
        return {
          status: 'unavailable' as const,
          reason: 'sdk_not_supported' as const,
          message: 'Runtime does not support context usage',
        }
      return entry.session.getContextUsage()
    },
    close: async (reason) => {
      try {
        await registry.close(sessionId, { closeCause: reason })
      } catch (error) {
        // Managed Worker shutdown always kills/reaps and cleans its scope. If
        // Registry already released the entry, execution is conclusively gone;
        // SessionManager must publish runtime_failed rather than retain a dead
        // wrapper for a retry that the one-shot supervisor cannot perform.
        if (registry.get(sessionId) === undefined) {
          console.error(
            `[session-manager] managed Runtime ${sessionId} terminated while close failed`,
            error,
          )
          if (reason === 'runtime_failed') return
          throw new ManagedRuntimeTerminatedError(error)
        }
        throw error
      }
    },
  }
}
