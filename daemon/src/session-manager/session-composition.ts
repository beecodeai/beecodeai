import { existsSync, mkdirSync, realpathSync } from 'node:fs'
import { rm } from 'node:fs/promises'
import { isAbsolute, join, relative, resolve } from 'node:path'
import type { ComputerConfig } from '../computer/config'
import type { DrizzleDb } from '../db/database'
import {
  advanceConsumedEventId,
  assertSessionCheckpointOwnership,
  bindSessionCheckpoint,
  getOrCreateSessionCheckpoint,
  getSessionCheckpoint,
} from '../db/session-checkpoints'
import { RpcError } from '../errors'
import { getGitStatus } from '../handlers/git-status'
import { getResourceGuard } from '../resources/resource-guard-singleton'
import { MANAGED_RUNTIME_MANIFEST } from '../runtime/managed-runtime-manifest'
import { createRuntimeWorkerSession } from '../runtime/worker/runtime-worker-factory'
import {
  formatCredentialContext,
  formatCredentialError,
  formatReferencedRepoContext,
  formatReferencedRepoError,
} from '../services/event-delivery-context'
import type { FirstPromptContext } from '../services/event-first-prompt'
import { observeReplyReminderEvents, updateReplyReminderMembers } from '../services/reply-reminder'
import { startDriver } from '../services/runtime-session-factory'
import {
  taskReferencedRepoDir,
  taskReferencedReposDir,
  taskSessionsDir,
  taskUploadsDir,
  taskWorkdir,
} from '../services/task-paths'
import { cloneRepo, prepareWorkdir, prepareWorkdirForAgent } from '../services/workdir'
import { buildWorkerInitialization } from '../services/worker-initialization'
import type { SessionRegistry } from '../session/registry'
import { extractMentionedCredentialIds, extractMentionedRepoIds } from '../utils/markdown-mentions'
import { SessionAttachmentMaterializer } from './attachment-materializer'
import { EventAdmissionCoordinator } from './event-admission-coordinator'
import { openManagedRuntime } from './managed-runtime-adapter'
import {
  classifyReplyBarrier,
  collectReplyBarrierSelection,
  formatHeldReply,
} from './reply-barrier'
import {
  classifyServerResourceError,
  materializeResource,
  type ResourceFailureReason,
  ResourceMaterializationError,
  resourceFailureMessage,
} from './resource-materialization'
import { ServerRequestError, SessionServerClient } from './server-client'
import { type EnsureSessionRequest, SessionManager, type SessionUnread } from './session-manager'
import { createSessionPrepare } from './session-prepare'

// 撤权/停用后 Server 对数据 RPC 回 401/403；事件消费对这类终态错误不再重试。
function isTerminalAuthError(error: unknown): boolean {
  return (
    error instanceof ServerRequestError &&
    (error.code === 'AccountDisabled' || error.code === 'PermissionDenied')
  )
}

export interface SessionCompositionOptions {
  db: DrizzleDb
  registry: SessionRegistry
  getComputerConfig(): ComputerConfig | null
  materialize: Parameters<typeof createSessionPrepare>[0]['materialize']
  rollback: Parameters<typeof createSessionPrepare>[0]['rollback']
  cleanupCredential?: Parameters<typeof createSessionPrepare>[0]['cleanupCredential']
  credentialRoot: string
  createWorker?: typeof createRuntimeWorkerSession
  prepareWorkdir?: (
    ...args: Parameters<typeof prepareExecutionWorkdir>
  ) => Promise<string | Awaited<ReturnType<typeof prepareExecutionWorkdir>>>
  prepareManagedRoot?: typeof prepareWorkdir
  prepareRepository?: typeof prepareWorkdirForAgent
  operationDeadlineMs?: number
  messageStoreBusyTimeoutMs?: number
  onStatusChanged?(sessionId: number): void
}

/**
 * 该 runtime 是否支持 turn 运行中投递（steer）。来自 manifest 数据字段 `midTurnInput`，
 * 供 driver 决定是否保留 turn-terminal hold（非 steer 型才 hold 以合并批）。
 */
function runtimeSupportsMidTurnInput(runtimeType: string): boolean {
  const entry = (MANAGED_RUNTIME_MANIFEST as Record<string, { midTurnInput?: string }>)[runtimeType]
  return entry?.midTurnInput === 'steer'
}

function configuredClient(options: SessionCompositionOptions): SessionServerClient {
  const config = options.getComputerConfig()
  if (!config) throw new Error('Computer configuration is unavailable')
  return new SessionServerClient({
    serverUrl: config.serverUrl,
    computerId: config.computerId,
    computerToken: config.computerToken,
  })
}

function resolveManagedWorkdirBinding(
  taskId: number,
  agentId: number,
): {
  referencePath: string
  managedRoot?: string
} {
  const textualRoot = taskWorkdir(taskId, agentId)
  if (!existsSync(textualRoot)) return { referencePath: textualRoot, managedRoot: textualRoot }
  const managedRoot = realpathSync(textualRoot)
  return { referencePath: managedRoot, managedRoot }
}

export async function prepareExecutionWorkdir(
  context: Awaited<ReturnType<SessionServerClient['getExecutionContext']>>,
  prepareManagedRoot: typeof prepareWorkdir = prepareWorkdir,
  prepareRepository: typeof prepareWorkdirForAgent = prepareWorkdirForAgent,
): Promise<{ path: string; warning?: string }> {
  const expectedRoot = taskWorkdir(context.task.id, context.agent.id)
  const preparedRoot = await prepareManagedRoot(context.agent.id, context.task.id)
  if (preparedRoot !== expectedRoot) throw new Error('Managed workdir root mismatch')
  if (context.repo.repoType !== 'git') return { path: preparedRoot }
  if (!context.repo.gitUrl || !context.repo.branch)
    return {
      path: preparedRoot,
      warning: '代码库配置无效，当前工作目录可能是已有旧内容或空白目录。',
    }
  const gitUrl = context.repo.gitUrl
  const branch = context.repo.branch
  const prepared = await materializeResource(async () => {
    const errors = await prepareRepository(preparedRoot, {
      id: context.repo.id,
      gitUrl,
      branch,
      allowInitScript: context.repo.allowInitScript,
      workdirCacheJson: context.repo.workdirCacheJson,
    })
    if (errors.length > 0) throw new ResourceMaterializationError('network', true)
  })
  if (prepared.status === 'failed') {
    await rm(`${preparedRoot}.tmp`, { recursive: true, force: true })
    return {
      path: preparedRoot,
      warning:
        '代码库克隆失败，当前工作目录可能是空白或旧内容；常见原因是目标机缺少访问该仓库的 Git 凭据（SSH key / credential helper / .netrc），具体错误见 daemon 日志。',
    }
  }
  return { path: preparedRoot }
}

function resumableRuntimeId(options: SessionCompositionOptions, sessionId: number) {
  return getSessionCheckpoint(options.db, sessionId)?.runtimeSessionId ?? null
}

type ExecutionContext = Awaited<ReturnType<SessionServerClient['getExecutionContext']>>
type ReferencedRepo = ExecutionContext['referencedRepos'][number]

function formatRepoNode(repo: ReferencedRepo, path: string): string {
  return formatReferencedRepoContext({
    repo: {
      id: repo.id,
      gitUrl: repo.gitUrl,
      branch: repo.branch,
      description: repo.description,
    },
    path,
  })
}

async function materializeReferencedRepoNode(context: ExecutionContext, repo: ReferencedRepo) {
  if (repo.repoType === 'local_path') {
    if (!repo.localPath) throw new ResourceMaterializationError('invalid_config', false)
    return formatRepoNode(repo, repo.localPath)
  }
  if (repo.repoType === 'empty' || repo.repoType === 'systemTest')
    return formatReferencedRepoContext({
      repo: { id: repo.id, gitUrl: null, branch: null, description: repo.description },
      instructions: '此代码库没有可物化的代码来源，仅作为任务背景参考。',
    })
  if (repo.repoType !== 'git' || !repo.gitUrl || !repo.branch)
    throw new ResourceMaterializationError('invalid_config', false)
  const target = taskReferencedRepoDir(context.task.id, repo.id)
  mkdirSync(taskReferencedReposDir(context.task.id), { recursive: true })
  const error = await cloneRepo(target, {
    id: repo.id,
    gitUrl: repo.gitUrl,
    branch: repo.branch,
    allowInitScript: false,
    workdirCacheJson: null,
  })
  if (error || !existsSync(target)) throw new ResourceMaterializationError('network', true)
  return formatRepoNode(repo, realpathSync(target))
}

function isRetryableFailure(reason: ResourceFailureReason): boolean {
  return reason === 'network' || reason === 'remote_transient' || reason === 'unknown'
}

async function materializeReferencedRepo(
  context: ExecutionContext,
  repo: ReferencedRepo,
  signal?: AbortSignal,
): Promise<{ node: string; failure?: ResourceFailureReason }> {
  const result = await materializeResource(() => materializeReferencedRepoNode(context, repo), {
    signal,
  })
  if (result.status === 'ready') return { node: result.value }
  await rm(`${taskReferencedRepoDir(context.task.id, repo.id)}.tmp`, {
    recursive: true,
    force: true,
  })
  return {
    node: formatReferencedRepoError(repo.id, resourceFailureMessage(result.reason)),
    failure: result.reason,
  }
}

async function materializeReferencedRepoNodes(
  context: ExecutionContext,
): Promise<{ nodes: Map<number, string>; failures: Map<number, ResourceFailureReason> }> {
  const nodes = new Map<number, string>()
  const failures = new Map<number, ResourceFailureReason>()
  for (const repo of context.referencedRepos) {
    if (repo.id === context.repo.id) continue
    const materialized = await materializeReferencedRepo(context, repo)
    nodes.set(repo.id, materialized.node)
    if (materialized.failure) failures.set(repo.id, materialized.failure)
  }
  return { nodes, failures }
}

interface MutableDeliveryContext {
  agentNames: Map<number, string>
  credentials: Map<number, string>
  referencedRepos: Map<number, string>
  repoCredentials: Map<number, readonly number[]>
}

interface ActiveDeliveryContext {
  request: EnsureSessionRequest
  context: MutableDeliveryContext
  credentialFailures: Map<number, ResourceFailureReason>
  repoFailures: Map<number, ResourceFailureReason>
  resolvedRepoMentions: Set<number>
  signal: AbortSignal
}

export function createSessionComposition(options: SessionCompositionOptions): {
  manager: SessionManager
} {
  const deliveryContexts = new Map<number, ActiveDeliveryContext>()
  const server = {
    getExecutionContext: (request: Parameters<SessionServerClient['getExecutionContext']>[0]) =>
      configuredClient(options).getExecutionContext(request),
    materializeCredential: (sessionId: number, credentialId: number) =>
      configuredClient(options).materializeCredential(sessionId, credentialId),
    materializeProvider: (sessionId: number, providerId: number) =>
      configuredClient(options).materializeProvider(sessionId, providerId),
  }
  const attachmentMaterializer = new SessionAttachmentMaterializer({
    download: (_taskId, attachmentRef, signal) =>
      configuredClient(options).downloadAttachment(attachmentRef, signal),
  })
  let manager!: SessionManager
  const coordinator = new EventAdmissionCoordinator({
    persistedCursor: (sessionId) =>
      getOrCreateSessionCheckpoint(options.db, sessionId).lastConsumedEventId,
    fetchPage: ({ sessionId, afterEventId }) =>
      configuredClient(options).catchUpTaskEvents(sessionId, afterEventId, 100),
    materializeDeliveryContext: async (request, events) => {
      const active = deliveryContexts.get(request.sessionId)
      if (!active) throw new Error(`Session ${request.sessionId} delivery context is unavailable`)
      const contents = events.map((event) =>
        'content' in event && typeof event.content === 'string' ? event.content : '',
      )
      const credentialIds = new Set(contents.flatMap(extractMentionedCredentialIds))
      const repoIds = new Set(contents.flatMap(extractMentionedRepoIds))
      const missingCredentialIds = [...credentialIds].filter(
        (credentialId) =>
          !active.context.credentials.has(credentialId) ||
          isRetryableFailure(active.credentialFailures.get(credentialId) ?? 'invalid_config'),
      )
      const missingRepoIds = [...repoIds].filter(
        (repoId) =>
          !active.resolvedRepoMentions.has(repoId) ||
          isRetryableFailure(active.repoFailures.get(repoId) ?? 'invalid_config'),
      )
      if (missingCredentialIds.length === 0 && missingRepoIds.length === 0) return

      const refreshed = await materializeResource(
        async () => {
          try {
            return await configuredClient(options).getExecutionContext(request)
          } catch (error) {
            throw classifyServerResourceError(error)
          }
        },
        { signal: active.signal },
      )
      if (refreshed.status === 'failed') {
        for (const credentialId of missingCredentialIds) {
          active.context.credentials.set(
            credentialId,
            formatCredentialError(credentialId, resourceFailureMessage(refreshed.reason)),
          )
          active.credentialFailures.set(credentialId, refreshed.reason)
        }
        for (const repoId of missingRepoIds) {
          active.context.referencedRepos.set(
            repoId,
            formatReferencedRepoError(repoId, resourceFailureMessage(refreshed.reason)),
          )
          active.repoFailures.set(repoId, refreshed.reason)
          active.resolvedRepoMentions.add(repoId)
        }
        return
      }
      const context = refreshed.value
      if (active.signal.aborted) throw new DOMException('Session preparation aborted', 'AbortError')
      const knownCredentialIds = new Set([
        ...context.task.credentialIds,
        ...context.repo.credentialIds,
        ...context.referencedRepos.flatMap((repo) => repo.credentialIds),
      ])
      const materializeCredential = async (credentialId: number) => {
        if (!knownCredentialIds.has(credentialId)) {
          active.context.credentials.set(
            credentialId,
            formatCredentialError(credentialId, resourceFailureMessage('not_found')),
          )
          active.credentialFailures.set(credentialId, 'not_found')
          return
        }
        const fetched = await materializeResource(
          async () => {
            try {
              return await configuredClient(options).materializeCredential(
                request.sessionId,
                credentialId,
              )
            } catch (error) {
              throw classifyServerResourceError(error)
            }
          },
          { signal: active.signal },
        )
        if (fetched.status === 'failed') {
          active.context.credentials.set(
            credentialId,
            formatCredentialError(credentialId, resourceFailureMessage(fetched.reason)),
          )
          active.credentialFailures.set(credentialId, fetched.reason)
          return
        }
        try {
          await options.materialize(request, fetched.value, active.signal)
        } catch (error) {
          if (error instanceof DOMException && error.name === 'AbortError') throw error
          await options.cleanupCredential?.(request.sessionId, credentialId)
          active.context.credentials.set(
            credentialId,
            formatCredentialError(credentialId, resourceFailureMessage('local_write_failed')),
          )
          active.credentialFailures.set(credentialId, 'local_write_failed')
          return
        }
        active.context.credentials.set(
          credentialId,
          formatCredentialContext({
            credential: {
              credentialId: fetched.value.credentialId,
              name: fetched.value.name,
              instructions: fetched.value.instructions,
              envKeys: fetched.value.envKeys,
              files: fetched.value.files.map((file) => ({ name: file.name })),
            },
            root: options.credentialRoot,
            sessionId: request.sessionId,
          }),
        )
        active.credentialFailures.delete(credentialId)
      }
      for (const repoId of missingRepoIds) {
        const repo = context.referencedRepos.find((candidate) => candidate.id === repoId)
        if (!repo) {
          active.context.referencedRepos.set(
            repoId,
            formatReferencedRepoError(repoId, resourceFailureMessage('not_found')),
          )
          active.repoFailures.set(repoId, 'not_found')
          active.resolvedRepoMentions.add(repoId)
          continue
        }
        active.context.repoCredentials.set(repoId, repo.credentialIds)
        for (const credentialId of repo.credentialIds) credentialIds.add(credentialId)
        const materialized = await materializeReferencedRepo(context, repo, active.signal)
        active.context.referencedRepos.set(repoId, materialized.node)
        if (materialized.failure) active.repoFailures.set(repoId, materialized.failure)
        else active.repoFailures.delete(repoId)
        active.resolvedRepoMentions.add(repoId)
      }
      for (const credentialId of credentialIds) {
        const failure = active.credentialFailures.get(credentialId)
        if (
          !active.context.credentials.has(credentialId) ||
          (failure && isRetryableFailure(failure))
        )
          await materializeCredential(credentialId)
      }
    },
    materialize: (taskId, refs, signal) => attachmentMaterializer.materialize(taskId, refs, signal),
    uploadsRoot: taskUploadsDir,
    queueForSession: (sessionId) => options.registry.get(sessionId)?.turnQueue,
    onAgentIds: (sessionId, agentIds) => {
      const entry = options.registry.get(sessionId)
      if (entry) updateReplyReminderMembers(entry, agentIds)
    },
    onAgentIdentities: (sessionId, identities) => {
      const active = deliveryContexts.get(sessionId)
      if (!active) return
      for (const identity of identities) active.context.agentNames.set(identity.id, identity.name)
    },
    onAdmitted: (sessionId, events) => {
      const entry = options.registry.get(sessionId)
      if (entry) observeReplyReminderEvents(entry, events)
    },
    isTerminalError: isTerminalAuthError,
    onError: (sessionId, error) => {
      console.error(`[event-catch-up] session ${sessionId} failed`)
      if (isTerminalAuthError(error)) void manager.failRuntime(sessionId)
    },
  })

  const readUnread = async (sessionId: number): Promise<SessionUnread> => {
    const checkpoint = getOrCreateSessionCheckpoint(options.db, sessionId)
    const active = deliveryContexts.get(sessionId)
    if (!active) throw new Error(`Session ${sessionId} is not running`)
    const agentId = checkpoint.agentId
    if (agentId === null) throw new Error(`Session ${sessionId} has no agent binding`)
    // 以本轮 turn 起始水位为基准：steer 中途注入的事件可能已推进 durable 水位，
    // 只看 durable 会漏拦；baseline 之前的已在本轮上文里，baseline 之后的才需要拦。
    const baseline = options.registry.turnBaseline(sessionId)
    const afterEventId = baseline ?? checkpoint.lastConsumedEventId
    const collection = await collectReplyBarrierSelection({
      afterEventId,
      agentId,
      fetchPage: (cursor) => configuredClient(options).catchUpTaskEvents(sessionId, cursor, 100),
    })
    const runtimeSupportsSteer =
      checkpoint.runtimeType !== null && runtimeSupportsMidTurnInput(checkpoint.runtimeType)
    const classification = classifyReplyBarrier({
      selection: collection,
      afterEventId,
      durableConsumedEventId: checkpoint.lastConsumedEventId,
      runtimeSupportsSteer,
    })
    if (!classification.held)
      return { text: '', count: 0, injectedCount: 0, throughEventId: afterEventId }

    let text = ''
    if (classification.pending.length > 0) {
      // 与正常投递同源：先物化 delivery context，再物化附件，最后格式化。
      text = await formatHeldReply({
        pending: classification.pending,
        agentId,
        isSoleAgent: collection.agentIds.length === 1,
        context: active.context,
        request: active.request,
        signal: active.signal,
        materializeDeliveryContext: (request, events) =>
          coordinator.materializeDeliveryContext(request, events),
        materializeAttachmentPaths: (taskId, events, signal) =>
          coordinator.materializeAttachmentPaths(taskId, events, signal),
      })
    }
    if (!runtimeSupportsSteer) {
      // queue 型：driver 本轮结束才会 drain，CLI 返回正文即唯一投递；推进 durable 水位防二次投递。
      advanceConsumedEventId(options.db, sessionId, classification.throughEventId)
      coordinator.committed(sessionId, classification.throughEventId)
    }
    // steer 型：正文交给 runtime 下一 step 注入，这里只推进 baseline，防止同一 turn 反复拦。
    options.registry.recordTurnBaseline(sessionId, classification.throughEventId)
    return {
      text,
      count: collection.visible.length,
      injectedCount: classification.injectedCount,
      throughEventId: classification.throughEventId,
    }
  }

  manager = new SessionManager({
    prepare: createSessionPrepare({
      server,
      preflight: (request) => resumableRuntimeId(options, request.sessionId),
      materialize: options.materialize,
      rollback: options.rollback,
      cleanupCredential: options.cleanupCredential,
      openRuntime: async (request, materialization, signal, runtimeSessionId) => {
        assertSessionCheckpointOwnership(options.db, {
          ...request,
          runtimeType: materialization.context.agent.runtimeType,
        })
        const guard = getResourceGuard()
        const preparedWorkdir = await (options.prepareWorkdir ?? prepareExecutionWorkdir)(
          materialization.context,
          options.prepareManagedRoot,
          options.prepareRepository,
        )
        const workdir = typeof preparedWorkdir === 'string' ? preparedWorkdir : preparedWorkdir.path
        materialization.repoPreparationWarning =
          typeof preparedWorkdir === 'string' ? undefined : preparedWorkdir.warning
        const referencedRepos = await materializeReferencedRepoNodes(materialization.context)
        if (signal.aborted) throw new DOMException('Session preparation aborted', 'AbortError')
        const computerConfig = options.getComputerConfig()
        if (!computerConfig) throw new Error('Computer configuration is unavailable')
        return openManagedRuntime({
          registry: options.registry,
          serverUrl: computerConfig.serverUrl,
          computerToken: computerConfig.computerToken,
          createWorker: options.createWorker ?? createRuntimeWorkerSession,
          initialization: buildWorkerInitialization(materialization.context.repo, workdir),
          createScope: (sessionId) => guard.createScope(sessionId),
          unregisterScope: (sessionId) => guard.unregisterScope(sessionId),
          bindSessionCheckpoint: (binding) => bindSessionCheckpoint(options.db, binding),
          startEventDriver: (sessionId, turnQueue, session) => {
            const context = materialization.context
            const deliveryContext = {
              agentNames: new Map([[context.agent.id, context.agent.name]]),
              credentials: new Map(
                materialization.credentials.map((credential) => [
                  credential.credentialId,
                  formatCredentialContext({
                    credential: {
                      credentialId: credential.credentialId,
                      name: credential.name,
                      instructions: credential.instructions,
                      envKeys: credential.envKeys,
                      files: credential.files.map((file) => ({ name: file.name })),
                    },
                    root: options.credentialRoot,
                    sessionId,
                  }),
                ]),
              ),
              referencedRepos: referencedRepos.nodes,
              repoCredentials: new Map(
                context.referencedRepos.map((repo) => [repo.id, repo.credentialIds]),
              ),
            }
            for (const [credentialId, reason] of materialization.credentialFailures) {
              deliveryContext.credentials.set(
                credentialId,
                formatCredentialError(credentialId, resourceFailureMessage(reason)),
              )
            }
            deliveryContexts.set(sessionId, {
              request,
              context: deliveryContext,
              credentialFailures: new Map(materialization.credentialFailures),
              repoFailures: referencedRepos.failures,
              resolvedRepoMentions: new Set(
                [...referencedRepos.failures]
                  .filter(([, reason]) => !isRetryableFailure(reason))
                  .map(([repoId]) => repoId),
              ),
              signal,
            })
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
              agent: {
                id: context.agent.id,
                name: context.agent.name,
                description: context.agent.description,
              },
              repo: {
                id: context.repo.id,
                repoType: context.repo.repoType,
                gitUrl: context.repo.gitUrl,
                branch: context.repo.branch ?? '',
                description: context.repo.description,
                subdirectory: context.repo.subdirectory,
                localPath: context.repo.localPath,
              },
              agentMemory: context.agentMemory,
              repoPreparationWarning: materialization.repoPreparationWarning,
              isResume: runtimeSessionId !== null,
              taskCredentialIds: context.task.credentialIds,
              repoCredentialIds: context.repo.credentialIds,
              referencedRepoIds: context.task.referencedRepoIds,
              deliveryContext,
            }
            const notice = options.registry.lastTerminalNotice(sessionId)
            if (notice) options.registry.enqueueSessionNotice(sessionId, notice)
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
              runtimeSupportsMidTurnInput(materialization.context.agent.runtimeType),
            )
          },
          request,
          materialization,
          workdir,
          runtimeSessionId,
          signal,
        })
      },
    }),
    onStatusChanged: (sessionId) => options.onStatusChanged?.(sessionId),
    onEventsAvailable: (request) => coordinator.wake(request),
    readUnread,
    onSessionClosing: (sessionId) => {
      deliveryContexts.delete(sessionId)
      void coordinator.close(sessionId)
    },
    resolveLiveBuffer: (sessionId) => options.registry.getStreamBuffer(sessionId),
    resolveCheckpoint: (sessionId) => getSessionCheckpoint(options.db, sessionId),
    operationDeadlineMs: options.operationDeadlineMs,
    messageStoreBusyTimeoutMs: options.messageStoreBusyTimeoutMs,
    resolveWorkdir: async (sessionId, activeRelationship) => {
      const binding = await configuredClient(options).getSessionBinding(sessionId)
      if (
        activeRelationship &&
        (binding.taskId !== activeRelationship.taskId ||
          binding.agentId !== activeRelationship.agentId)
      )
        throw new Error(`Session binding relationship mismatch for session ${sessionId}`)
      return resolveManagedWorkdirBinding(binding.taskId, binding.agentId).referencePath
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
      const binding = resolveManagedWorkdirBinding(context.task.id, context.agent.id)
      if (!binding.managedRoot)
        throw new Error('Git status is only available for Daemon-managed workdirs')
      const rel = relative(resolve(binding.managedRoot), resolve(binding.referencePath))
      if (rel.startsWith('..') || isAbsolute(rel))
        throw new Error('Git status workdir escapes managed root')
      const result = await getGitStatus(binding.referencePath, binding.managedRoot, {
        repoId: context.repo.id,
      })
      if (result.status === 'error' && result.reason === 'timeout')
        throw new RpcError('OutcomeUnknown', `Git status timed out: ${result.message}`)
      return result
    },
    resolveMessageStorePath: async (sessionId, activeRelationship) => {
      const binding = await configuredClient(options).getSessionBinding(sessionId)
      if (activeRelationship) {
        if (
          binding.taskId !== activeRelationship.taskId ||
          binding.agentId !== activeRelationship.agentId
        )
          throw new Error(`Session binding relationship mismatch for session ${sessionId}`)
      }
      return join(taskSessionsDir(binding.taskId), `${sessionId}.sqlite`)
    },
  })
  return { manager }
}
