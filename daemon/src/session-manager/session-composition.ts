import { existsSync, realpathSync, statSync } from 'node:fs'
import { isAbsolute, join, relative, resolve } from 'node:path'
import type { ComputerConfig } from '../computer/config'
import type { DrizzleDb } from '../db/database'
import {
  getOrCreateSessionCheckpoint,
  getSessionCheckpoint,
  resetSessionCheckpointForFreshExecution,
  setRuntimeSessionId,
} from '../db/session-checkpoints'
import { getBeecodeaiDir } from '../env-config'
import { RpcError } from '../errors'
import { getGitStatus } from '../handlers/git-status'
import { getResourceGuard } from '../resources/resource-guard-singleton'
import { createRuntimeWorkerSession } from '../runtime/worker/runtime-worker-factory'
import type { FirstPromptContext } from '../services/event-first-prompt'
import { startDriver } from '../services/runtime-session-factory'
import { taskSessionsDir, taskSessionWrappersDir, taskWorkdir } from '../services/task-paths'
import {
  prepareLocalPath,
  prepareWorkdir,
  prepareWorkdirForAgent,
  resolveSubdir,
} from '../services/workdir'
import type { SessionRegistry } from '../session/registry'
import { SessionAttachmentMaterializer } from './attachment-materializer'
import { EventAdmissionCoordinator } from './event-admission-coordinator'
import { openManagedRuntime } from './managed-runtime-adapter'
import { SessionServerClient } from './server-client'
import { SessionManager } from './session-manager'
import { createSessionPrepare } from './session-prepare'
import { StatusNotifier } from './status-notifier'

export interface SessionCompositionOptions {
  db: DrizzleDb
  registry: SessionRegistry
  getComputerConfig(): ComputerConfig | null
  materialize: Parameters<typeof createSessionPrepare>[0]['materialize']
  rollback: Parameters<typeof createSessionPrepare>[0]['rollback']
  credentialRoot: string
  createWorker?: typeof createRuntimeWorkerSession
  prepareWorkdir?: typeof prepareExecutionWorkdir
  prepareManagedRoot?: typeof prepareWorkdir
  prepareRepository?: typeof prepareWorkdirForAgent
  operationDeadlineMs?: number
  messageStoreBusyTimeoutMs?: number
}

function configuredClient(options: SessionCompositionOptions): SessionServerClient {
  const config = options.getComputerConfig()
  if (!config) throw new Error('Computer configuration is unavailable')
  return new SessionServerClient({ serverUrl: config.serverUrl, computerId: config.computerId })
}

function assertWithin(root: string, target: string): void {
  if (target !== root && !target.startsWith(`${root}/`))
    throw new Error(`Execution workdir escapes managed root: ${target}`)
}

function resolveCleanupWorkdirBinding(
  context: Awaited<ReturnType<SessionServerClient['getExecutionContext']>>,
): { referencePath: string; managedRoot?: string } {
  if (context.repo.repoType === 'local_path') {
    if (!context.repo.localPath) throw new Error('Local repository path is unavailable')
    const root = realpathSync(context.repo.localPath)
    const referencePath = realpathSync(resolveSubdir(root, context.repo.subdirectory))
    return { referencePath }
  }
  const textualRoot = taskWorkdir(context.task.id, context.agent.id)
  if (!existsSync(textualRoot)) return { referencePath: textualRoot, managedRoot: textualRoot }
  const managedRoot = realpathSync(textualRoot)
  const candidate = resolveSubdir(managedRoot, context.repo.subdirectory)
  const referencePath = realpathSync(candidate)
  assertWithin(managedRoot, referencePath)
  return { referencePath, managedRoot }
}

export async function prepareExecutionWorkdir(
  context: Awaited<ReturnType<SessionServerClient['getExecutionContext']>>,
  prepareManagedRoot: typeof prepareWorkdir = prepareWorkdir,
  prepareRepository: typeof prepareWorkdirForAgent = prepareWorkdirForAgent,
): Promise<string> {
  if (context.repo.repoType === 'local_path') {
    if (!context.repo.localPath) throw new Error('Local repository path is unavailable')
    const prepared = prepareLocalPath(context.repo.localPath)
    if (prepared.error) throw new Error('Local repository path is invalid')
    return resolveSubdir(prepared.workdir, context.repo.subdirectory)
  }
  const expectedRoot = taskWorkdir(context.task.id, context.agent.id)
  const preparedRoot = await prepareManagedRoot(context.agent.id, context.task.id)
  if (preparedRoot !== expectedRoot) throw new Error('Managed workdir root mismatch')
  if (context.repo.repoType === 'systemTest') return preparedRoot
  if (!context.repo.gitUrl || !context.repo.branch)
    throw new Error('Git repository configuration is incomplete')
  const errors = await prepareRepository(preparedRoot, {
    id: context.repo.id,
    gitUrl: context.repo.gitUrl,
    branch: context.repo.branch,
    allowInitScript: context.repo.allowInitScript,
    workdirCacheJson: context.repo.workdirCacheJson,
  })
  if (errors.length > 0) throw new Error('Repository preparation failed')
  const managedRoot = realpathSync(preparedRoot)
  const referencePath = realpathSync(resolveSubdir(managedRoot, context.repo.subdirectory))
  assertWithin(managedRoot, referencePath)
  if (!statSync(referencePath).isDirectory())
    throw new Error('Repository working directory is unavailable')
  return referencePath
}

function resumableRuntimeId(options: SessionCompositionOptions, sessionId: string, taskId: string) {
  const checkpoint = getSessionCheckpoint(options.db, sessionId)
  if (!checkpoint?.runtimeSessionId) return null
  const messageStorePath = join(taskSessionsDir(taskId), `${sessionId}.sqlite`)
  if (existsSync(messageStorePath) && statSync(messageStorePath).isFile())
    return checkpoint.runtimeSessionId
  resetSessionCheckpointForFreshExecution(options.db, sessionId)
  return null
}

export function createSessionComposition(options: SessionCompositionOptions): {
  manager: SessionManager
  notifier: StatusNotifier
} {
  const server = {
    getExecutionContext: (request: Parameters<SessionServerClient['getExecutionContext']>[0]) =>
      configuredClient(options).getExecutionContext(request),
    materializeCredential: (sessionId: string, credentialId: string) =>
      configuredClient(options).materializeCredential(sessionId, credentialId),
    materializeProvider: (sessionId: string, providerId: string) =>
      configuredClient(options).materializeProvider(sessionId, providerId),
  }
  const attachmentMaterializer = new SessionAttachmentMaterializer({
    root: join(getBeecodeaiDir(), 'session-event-cache'),
    download: (sessionId, attachmentRef) =>
      configuredClient(options).downloadAttachment(sessionId, attachmentRef),
  })
  const coordinator = new EventAdmissionCoordinator({
    persistedCursor: (sessionId) =>
      getOrCreateSessionCheckpoint(options.db, sessionId).lastConsumedEventId,
    fetchPage: ({ sessionId, afterEventId }) =>
      configuredClient(options).catchUpTaskEvents(sessionId, afterEventId, 100),
    materialize: (sessionId, refs) => attachmentMaterializer.materialize(sessionId, refs),
    uploadsRoot: (sessionId) =>
      join(getBeecodeaiDir(), 'session-event-cache', sessionId, 'uploads'),
    queueForSession: (sessionId) => options.registry.get(sessionId)?.turnQueue,
    onError: (sessionId, error) =>
      console.error(`[event-catch-up] session ${sessionId} failed:`, error),
  })
  let notifier!: StatusNotifier
  let manager!: SessionManager
  manager = new SessionManager({
    prepare: createSessionPrepare({
      server,
      preflight: (request) => resumableRuntimeId(options, request.sessionId, request.taskId),
      materialize: options.materialize,
      rollback: options.rollback,
      openRuntime: async (request, materialization, signal, runtimeSessionId) => {
        const guard = getResourceGuard()
        const workdir = await (options.prepareWorkdir ?? prepareExecutionWorkdir)(
          materialization.context,
          options.prepareManagedRoot,
          options.prepareRepository,
        )
        if (signal.aborted) throw new DOMException('Session preparation aborted', 'AbortError')
        const computerConfig = options.getComputerConfig()
        if (!computerConfig) throw new Error('Computer configuration is unavailable')
        return openManagedRuntime({
          registry: options.registry,
          serverUrl: computerConfig.serverUrl,
          createWorker: options.createWorker ?? createRuntimeWorkerSession,
          createScope: (sessionId) => guard.createScope(sessionId),
          unregisterScope: (sessionId) => guard.unregisterScope(sessionId),
          setRuntimeSessionId: (sessionId, nextRuntimeSessionId) =>
            setRuntimeSessionId(options.db, sessionId, nextRuntimeSessionId),
          startEventDriver: (sessionId, turnQueue, session) => {
            const context = materialization.context
            const firstPromptContext: FirstPromptContext = {
              task: {
                id: context.task.id,
                title: context.task.title,
                description: context.task.description || undefined,
                workflowStage: context.task.workflowStage,
                privilegedMode: context.task.privilegedMode,
                isRecurring: context.task.isRecurring,
                recurrenceRule: context.task.recurrenceRule,
                executorAgentId: context.task.executorAgentId,
                reviewerAgentId: context.task.reviewerAgentId,
                agentIds: context.task.agentIds,
              },
              isResume: runtimeSessionId !== null,
            }
            startDriver(
              options.registry,
              sessionId,
              request.agentId,
              turnQueue,
              firstPromptContext,
              session,
              false,
              (maxEventId) => coordinator.committed(sessionId, maxEventId),
              () => manager.failRuntime(sessionId),
            )
          },
          request,
          materialization,
          workdir,
          runtimeSessionId,
          signal,
          credentialRoot: options.credentialRoot,
        })
      },
    }),
    onStatusChanged: (sessionId, status) => notifier.changed(sessionId, status),
    onEventsAvailable: (request) => coordinator.wake(request),
    onSessionClosing: (sessionId) => void coordinator.close(sessionId),
    resolveLiveBuffer: (sessionId) => options.registry.getStreamBuffer(sessionId),
    resolveCleanupAssets: async (sessionId, activeRelationship) => {
      const context = await configuredClient(options).getExecutionContext(
        activeRelationship ?? { sessionId: sessionId },
      )
      if (activeRelationship) {
        if (
          context.session.taskId !== activeRelationship.taskId ||
          context.session.agentId !== activeRelationship.agentId
        )
          throw new Error(`execution context relationship mismatch for session ${sessionId}`)
      }
      const taskId = context.session.taskId
      const workdir = resolveCleanupWorkdirBinding(context)
      return {
        managedRoot: getBeecodeaiDir(),
        storePath: join(taskSessionsDir(taskId), `${sessionId}.sqlite`),
        wrapperPath: taskSessionWrappersDir(taskId, sessionId),
        workdirReferencePath: workdir.referencePath,
        workdirDeletePath: workdir.managedRoot,
        eventCachePath: join(getBeecodeaiDir(), 'session-event-cache', sessionId),
        materializationPath: join(options.credentialRoot, sessionId),
      }
    },
    operationDeadlineMs: options.operationDeadlineMs,
    messageStoreBusyTimeoutMs: options.messageStoreBusyTimeoutMs,
    resolveWorkdir: async (sessionId, activeRelationship) => {
      const context = await configuredClient(options).getExecutionContext(
        activeRelationship ?? { sessionId: sessionId },
      )
      if (
        activeRelationship &&
        (context.session.taskId !== activeRelationship.taskId ||
          context.session.agentId !== activeRelationship.agentId)
      )
        throw new Error(`execution context relationship mismatch for session ${sessionId}`)
      return resolveCleanupWorkdirBinding(context).referencePath
    },
    resolveGitStatus: async (sessionId, activeRelationship) => {
      const context = await configuredClient(options).getExecutionContext(
        activeRelationship ?? { sessionId: sessionId },
      )
      if (
        activeRelationship &&
        (context.session.taskId !== activeRelationship.taskId ||
          context.session.agentId !== activeRelationship.agentId)
      )
        throw new Error(`execution context relationship mismatch for session ${sessionId}`)
      const binding = resolveCleanupWorkdirBinding(context)
      if (!binding.managedRoot)
        throw new Error('Git status is only available for Daemon-managed workdirs')
      const rel = relative(resolve(binding.managedRoot), resolve(binding.referencePath))
      if (rel.startsWith('..') || isAbsolute(rel))
        throw new Error('Git status workdir escapes managed root')
      const result = await getGitStatus(binding.referencePath, binding.managedRoot)
      if (result.status === 'error' && result.reason === 'timeout')
        throw new RpcError('OutcomeUnknown', `Git status timed out: ${result.message}`)
      return result
    },
    resolveMessageStorePath: async (sessionId, activeRelationship) => {
      const context = await configuredClient(options).getExecutionContext(
        activeRelationship ?? { sessionId: sessionId },
      )
      if (activeRelationship) {
        if (
          context.session.taskId !== activeRelationship.taskId ||
          context.session.agentId !== activeRelationship.agentId
        )
          throw new Error(`execution context relationship mismatch for session ${sessionId}`)
      }
      return join(taskSessionsDir(context.session.taskId), `${sessionId}.sqlite`)
    },
  })
  notifier = new StatusNotifier({
    send: (sessionId) => configuredClient(options).notifyStatusChanged(sessionId),
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    onAcknowledged: (sessionId, status) => manager.acknowledgeStatus(sessionId, status),
  })
  return { manager, notifier }
}
