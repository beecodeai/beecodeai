import { isAbsolute, join, relative, resolve } from 'node:path'
import type { ComputerConfig } from '../computer/config'
import type { DrizzleDb } from '../db/database'
import {
  assertSessionCheckpointOwnership,
  bindSessionCheckpoint,
  getSessionCheckpoint,
} from '../db/session-checkpoints'
import { RpcError } from '../errors'
import { getGitStatus } from '../handlers/git-status'
import { getResourceGuard } from '../resources/resource-guard-singleton'
import { MANAGED_RUNTIME_MANIFEST } from '../runtime/managed-runtime-manifest'
import { createRuntimeWorkerSession } from '../runtime/worker/runtime-worker-factory'
import { createBriefingDueCandidateHandler } from '../services/briefing-due'
import {
  type ContextResetCandidate,
  createContextResetCandidateHandler,
} from '../services/context-reset-candidate'
import { formatCredentialAvailableContext } from '../services/event-delivery-context'
import type { FirstPromptContext } from '../services/event-first-prompt'
import { ensureDeviceGitIdentity } from '../services/git-identity'
import { startDriver } from '../services/runtime-session-factory'
import { sessionStorePath, taskAgentCredentialsDir } from '../services/task-paths'
import type { prepareWorkdir, prepareWorkdirForAgent } from '../services/workdir'
import { buildWorkerInitialization } from '../services/worker-initialization'
import type { SessionRegistry } from '../session/registry'
import {
  RESTART_CONTINUATION_PROMPT,
  shouldContinueFromFacts,
} from '../session/restart-continuation'
import { requestContextReset } from './context-reset-request'
import { openManagedRuntime } from './managed-runtime-adapter'
import { ServerRequestError, SessionServerClient } from './server-client'
import { createSessionDelivery, type MutableDeliveryContext } from './session-delivery'
import { reconcileLocalSessionData } from './session-local-data'
import { SessionManager } from './session-manager'
import type {
  CredentialUseResult,
  EnsureSessionRequest,
  RepoUseParams,
  RepoUseResult,
} from './session-manager-contract'
import { createSessionPrepare } from './session-prepare'
import {
  persistPrepareFailureNotice,
  persistRepoPreparationNotice,
} from './session-prepare-notices'
import { createReplyReminderCandidateHandler } from './session-reply-reminder'
import { classifySessionRecovery, resumableRuntimeId } from './session-resume'
import {
  formatReferencedRepoNode,
  formatReferencedRepoNodes,
  materializeRepoUse,
  prepareExecutionWorkdir,
  resolveManagedWorkdirBinding,
} from './session-workdir'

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
  /** 按 (taskId, credentialId) 删掉所有 Agent 的落盘副本，返回删除数。 */
  cleanupCredential?(taskId: number, credentialId: number): Promise<number>
  pruneCredentials?: Parameters<typeof createSessionPrepare>[0]['pruneCredentials']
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

export function createSessionComposition(options: SessionCompositionOptions): {
  manager: SessionManager
} {
  let manager!: SessionManager
  const delivery = createSessionDelivery({
    options,
    getManager: () => manager,
    client: () => configuredClient(options),
    runtimeSupportsMidTurnInput,
    isTerminalAuthError,
    formatReferencedRepoNode,
  })
  const { deliveryContexts, server, coordinator, readUnread } = delivery

  const credentialUse = async (
    sessionId: number,
    credentialId: number,
  ): Promise<CredentialUseResult> => {
    const active = deliveryContexts.get(sessionId)
    if (!active) throw new RpcError('SessionNotFound', `会话 ${sessionId} 未运行，无法取用凭证`)
    const fetched = await configuredClient(options).materializeCredential(sessionId, credentialId)
    await options.materialize(active.request, fetched, active.signal)
    const credentialRoot = join(
      taskAgentCredentialsDir(active.request.taskId, active.request.agentId),
      String(credentialId),
    )
    return {
      credentialId: fetched.credentialId,
      name: fetched.name,
      instructions: fetched.instructions,
      envKeys: fetched.envKeys,
      envFile: fetched.envText.length > 0 ? join(credentialRoot, 'credential.env') : null,
      files: fetched.files.map((file) => ({
        name: file.name,
        path: join(credentialRoot, 'files', file.name),
      })),
    }
  }

  const credentialCleanup = async (taskId: number, credentialId: number): Promise<number> => {
    if (!options.cleanupCredential) return 0
    return await options.cleanupCredential(taskId, credentialId)
  }

  // 引用库按需物化：每次调用都物化（同源已克隆则直接复用），不做回收。
  // 权限由 CLI 先行的 repo/get 判定；这里只负责本机执行。
  const repoUse = async (sessionId: number, params: RepoUseParams): Promise<RepoUseResult> => {
    const active = deliveryContexts.get(sessionId)
    if (!active) throw new RpcError('SessionNotFound', `会话 ${sessionId} 未运行，无法取用代码库`)
    const computerId = options.getComputerConfig()?.computerId ?? null
    return await materializeRepoUse(active.request.taskId, params, computerId)
  }

  /**
   * ensure 没有 entry 时的恢复分类：有未收口 turn（要续跑）或有未消费 Task Event（要投递）
   * 才物化 runtime；两者都没有就 no-op，避免 daemon 重启时把所有 idle 会话一起拉起。
   * 判定只读，不推进水位、不物化附件。
   */
  const classifyRecovery = (request: EnsureSessionRequest) =>
    classifySessionRecovery(
      {
        db: options.db,
        client: () => configuredClient(options),
      },
      request,
    )

  /**
   * 读消息前的数据可信性检查（只读）：本机断点属于另一个会话、或身份未知且游标超前时，
   * 不把旧库当历史显示。真正的改名/删行在会话启动的准备阶段完成。
   */
  const messageReadIssue = async (sessionId: number): Promise<string | null> => {
    const checkpoint = getSessionCheckpoint(options.db, sessionId)
    if (!checkpoint) return null
    const binding = await configuredClient(options)
      .getSessionBinding(sessionId)
      .catch(() => null)
    if (!binding) return null
    const identityMismatch =
      checkpoint.sessionCreatedAt !== null &&
      binding.createdAt !== undefined &&
      checkpoint.sessionCreatedAt !== binding.createdAt
    const ownershipMismatch =
      (checkpoint.taskId !== null && checkpoint.taskId !== binding.taskId) ||
      (checkpoint.agentId !== null && checkpoint.agentId !== binding.agentId)
    const cursorAhead =
      binding.taskLastEventId !== undefined &&
      checkpoint.lastConsumedEventId > binding.taskLastEventId
    if (
      identityMismatch ||
      ownershipMismatch ||
      (cursorAhead && checkpoint.sessionCreatedAt === null)
    )
      return '本地会话记录属于旧数据，开始会话后会从新对话继续；旧记录仍保留在本机。'
    return null
  }

  // 候选处理器在 manager 之后创建；会话关闭回调先捕获它，用可选链避免时序问题。
  let contextResetCandidate: ContextResetCandidate | undefined
  manager = new SessionManager({
    prepare: createSessionPrepare({
      server,
      preflight: (request) =>
        resumableRuntimeId(
          { db: options.db, client: () => configuredClient(options) },
          request.sessionId,
        ),
      materialize: options.materialize,
      pruneCredentials: options.pruneCredentials,
      openRuntime: async (request, materialization, signal, runtimeSessionId) => {
        assertSessionCheckpointOwnership(options.db, {
          ...request,
          runtimeType: materialization.context.agent.runtimeType,
        })
        // 没有全局 git 身份的设备（安卓主机版新装等）在任务开始前补齐设备 owner 身份；
        // 只补缺失、不覆盖，失败只记日志，不阻断会话。
        await ensureDeviceGitIdentity({
          name: materialization.context.gitUserName,
          email: materialization.context.gitUserEmail,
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
        // 两个 warning 来源（代码库配置无效 / 克隆失败）都要在会话消息里可见，否则失败是静默的。
        if (materialization.repoPreparationWarning) {
          persistRepoPreparationNotice({
            sessionId: request.sessionId,
            taskId: request.taskId,
            runtimeType: materialization.context.agent.runtimeType,
            text: materialization.repoPreparationWarning,
          })
        }
        const referencedRepoNodes = formatReferencedRepoNodes(materialization.context)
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
            const deliveryContext: MutableDeliveryContext = {
              agentNames: new Map([[context.agent.id, context.agent.name]]),
              userNames: new Map(),
              programTokenNames: new Map(),
              taskTitles: new Map(),
              workfiles: new Map(),
              ownerUserId: null,
              creatorUserId: null,
              agentIds: [...(context.task.agentIds ?? [])],
              credentials: new Map<number, string>(
                (context.credentialCatalog ?? []).map((entry) => [
                  entry.credentialId,
                  formatCredentialAvailableContext(entry),
                ]),
              ),
              referencedRepos: referencedRepoNodes,
            }
            deliveryContexts.set(sessionId, {
              request,
              context: deliveryContext,
              checkedCredentialIds: new Set<number>(),
              resolvedRepoMentions: new Set<number>(),
              signal,
            })
            const firstPromptContext: FirstPromptContext = {
              task: {
                id: context.task.id,
                title: context.task.title,
                workflowStage: context.task.workflowStage,
                privilegedMode: context.task.privilegedMode,
                isRecurring: context.task.isRecurring,
                recurrenceRule: context.task.recurrenceRule,
                executorAgentId: context.task.executorAgentId,
                reviewerAgentId: context.task.reviewerAgentId,
                agentIds: context.task.agentIds,
                parentTaskId: context.task.parentTaskId,
                parentTitle: context.task.parentTitle,
                childTasks: context.task.childTasks,
              },
              agent: {
                id: context.agent.id,
                name: context.agent.name,
                description: context.agent.description,
              },
              repo: {
                id: context.repo.id,
                name: context.repo.name,
                repoType: context.repo.repoType,
                gitUrl: context.repo.gitUrl,
                branch: context.repo.branch ?? '',
                description: context.repo.description,
                subdirectory: context.repo.subdirectory,
                localPath: context.repo.localPath,
              },
              team: {
                id: context.task.teamId,
                name: context.task.teamName,
                description: context.task.teamDescription ?? null,
              },
              agentMemory: context.agentMemory,
              repoPreparationWarning: materialization.repoPreparationWarning,
              isResume: runtimeSessionId !== null,
              credentialIds: (context.credentialCatalog ?? []).map((entry) => entry.credentialId),
              referencedRepoIds: context.task.referencedRepoIds,
              deliveryContext,
            }
            const notice = options.registry.lastTerminalNotice(sessionId)
            if (notice) options.registry.enqueueSessionNotice(sessionId, notice)
            // daemon 重启中断：resume 原生会话后，用本机 durable 事实判定上一代有未收口 turn，
            // 排入合成续跑提示，让 Agent 自检后从中断处继续（任务 43964）。
            const resumeReader = options.registry.get(sessionId)?.messageReader
            if (
              runtimeSessionId !== null &&
              resumeReader &&
              shouldContinueFromFacts(resumeReader.listControlFacts(0))
            )
              options.registry.enqueueSessionNotice(sessionId, RESTART_CONTINUATION_PROMPT)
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
    onPrepareFailed: (request, error) =>
      persistPrepareFailureNotice({
        sessionId: request.sessionId,
        taskId: request.taskId,
        runtimeType: getSessionCheckpoint(options.db, request.sessionId)?.runtimeType ?? null,
        error,
      }),
    onEventsAvailable: (request) => coordinator.wake(request),
    readUnread,
    requestReset: (sessionId) => options.registry.requestReset(sessionId),
    credentialUse,
    credentialCleanup,
    repoUse,
    onSessionClosing: (sessionId) => {
      deliveryContexts.delete(sessionId)
      contextResetCandidate?.forget(sessionId)
      // 凭证归 Task Agent，不随会话终态删除；只有任务关闭 / 删任务根 / 撤销时才清。
      void coordinator.close(sessionId)
    },
    resolveLiveBuffer: (sessionId) => options.registry.getStreamBuffer(sessionId),
    resolveCheckpoint: (sessionId) => getSessionCheckpoint(options.db, sessionId),
    classifyRecovery,
    reconcileLocalData: (params) => reconcileLocalSessionData(options.db, params),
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
      // 没有 Git 事实可读（empty 等）；返回稳定空态，不让 UI 显示「读取失败」。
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
    messageReadIssue,
    resolveMessageStorePath: async (sessionId, activeRelationship) => {
      const binding = await configuredClient(options).getSessionBinding(sessionId)
      if (activeRelationship) {
        if (
          binding.taskId !== activeRelationship.taskId ||
          binding.agentId !== activeRelationship.agentId
        )
          throw new Error(`Session binding relationship mismatch for session ${sessionId}`)
      }
      return sessionStorePath(binding.taskId, sessionId)
    },
  })
  options.registry.setReplyReminderCandidateHandler(
    createReplyReminderCandidateHandler({
      registry: options.registry,
      catchUp: (sessionId, deadlineMs) => coordinator.catchUp(sessionId, deadlineMs),
      // 生产 composition 不传 operationDeadlineMs（daemon.ts 未传），取 options 会得到
      // undefined，setTimeout(undefined) 变成 0ms，追平永远超时；必须取 manager 的生效值。
      deadlineMs: manager.operationDeadlineMs,
    }),
  )
  options.registry.setBriefingDueCandidateHandler(
    createBriefingDueCandidateHandler({
      registry: options.registry,
      briefingDue: (sessionId) =>
        configuredClient(options).briefingDue(sessionId, AbortSignal.timeout(3000)),
    }),
  )
  // turn 终态：先执行已登记的重置；没有标记时才按用量决定要不要提醒。
  contextResetCandidate = createContextResetCandidateHandler({
    registry: options.registry,
    reset: (sessionId) =>
      requestContextReset(configuredClient(options), {
        sessionId,
        compactionCount: options.registry.compactionCount(sessionId),
      }).then((result) => {
        if (result.kind === 'failed')
          console.error(`[context-reset] session=${sessionId} failed: ${result.reason}`)
      }),
  })
  options.registry.setContextResetCandidateHandler(contextResetCandidate.handle)
  return { manager }
}
