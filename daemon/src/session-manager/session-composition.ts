import { existsSync, mkdirSync, readdirSync, realpathSync, rmSync } from 'node:fs'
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
import { selectCredentialIdsToRefresh } from '../services/delivery-refresh'
import {
  formatCredentialAvailableContext,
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
import { SESSION_TERMINATED } from '../session/control-facts'
import { SessionMessageReader, SessionMessageWriter } from '../session/message-store/sqlite-store'
import type { SessionRegistry } from '../session/registry'
import {
  RESTART_CONTINUATION_PROMPT,
  shouldContinueFromFacts,
} from '../session/restart-continuation'
import { extractMentionedRepoIds } from '../utils/markdown-mentions'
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
import {
  type CredentialUseResult,
  type EnsureSessionRequest,
  SessionManager,
  type SessionUnread,
} from './session-manager'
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
  /** 测试缝：引用库目录回收；默认 reconcileReferencedRepoDirs。 */
  reconcileReferencedRepos?: (taskId: number, keepRepoIds: ReadonlySet<number>) => void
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

/**
 * 读本机 Message Store，判断该会话上一代是否被 daemon 重启中断、需要自动续跑。
 * 读失败按需要续跑处理：宁可多拉起一次 runtime，也不要把已经受理的工作丢掉。
 */
function shouldContinueAfterRestart(sessionId: number, taskId: number): boolean {
  const storePath = join(taskSessionsDir(taskId), `${sessionId}.sqlite`)
  if (!existsSync(storePath)) return false
  let reader: SessionMessageReader | undefined
  try {
    reader = new SessionMessageReader(sessionId, storePath)
    return shouldContinueFromFacts(reader.listControlFacts(0))
  } catch (error) {
    console.error(`[recovery] continuation classification failed for ${sessionId}:`, error)
    return true
  } finally {
    reader?.close()
  }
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

/**
 * 回收不再授权的引用库目录：失权/软删后服务端不再下发该库，已 clone 的目录必须清掉，
 * 否则代码仍留在任务电脑上。只处理 referenced-repos 下的正整数 repoId 目录，不动其它内容。
 * best-effort：删除失败记 warn，不因此阻塞会话启动。
 */
export function reconcileReferencedRepoDirs(
  taskId: number,
  keepRepoIds: ReadonlySet<number>,
): void {
  const root = taskReferencedReposDir(taskId)
  if (!existsSync(root)) return
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue
    const repoId = Number(entry.name)
    if (!Number.isSafeInteger(repoId) || repoId <= 0 || keepRepoIds.has(repoId)) continue
    try {
      rmSync(join(root, entry.name), { recursive: true, force: true })
    } catch (error) {
      console.warn(`[session-manager] reclaim referenced repo dir failed: ${entry.name}`, error)
    }
  }
}

async function materializeReferencedRepoNodes(
  context: ExecutionContext,
  reconcile: (
    taskId: number,
    keepRepoIds: ReadonlySet<number>,
  ) => void = reconcileReferencedRepoDirs,
): Promise<{ nodes: Map<number, string>; failures: Map<number, ResourceFailureReason> }> {
  const nodes = new Map<number, string>()
  const failures = new Map<number, ResourceFailureReason>()
  reconcile(context.task.id, new Set(context.referencedRepos.map((r) => r.id)))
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
  userNames: Map<number, string>
  ownerUserId: number | null
  creatorUserId: number | null
  credentials: Map<number, string>
  referencedRepos: Map<number, string>
  repoCredentials: Map<number, readonly number[]>
}

interface ActiveDeliveryContext {
  request: EnsureSessionRequest
  context: MutableDeliveryContext
  /** 本会话「已查过且 catalog 中仍不存在」的凭证 id：避免 Agent @ 任意 id 逼 Server 反复刷新。 */
  checkedCredentialIds: Set<number>
  repoFailures: Map<number, ResourceFailureReason>
  resolvedRepoMentions: Set<number>
  signal: AbortSignal
}

/**
 * prepare 失败时把服务信息写进该会话自己的 Message Store，供会话详情页展示。
 *
 * 路径直接用 request.taskId 推导，不经过 server getSessionBinding：prepare 失败可能
 * 正是因为 Server 侧故障，此时不能再依赖 Server 才能把原因写下来。
 * 写失败只记日志、绝不抛出，避免掩盖 prepare 的原始失败。
 *
 * raw 行故意用非生命周期 contentType 'error'（不是 control_fact）：restart-continuation
 * 只读 raw control_fact，若这里写出一条 dead 终态事实，会让「硬崩溃（无终态）需要续跑」
 * 的规则 C 失效。展示走 normalized 行，不依赖 raw。 */
export function persistPrepareFailureNotice(params: {
  sessionId: number
  taskId: number
  runtimeType: string | null
  error: unknown
}): void {
  try {
    const message = rootErrorMessage(params.error)
    const notice = `服务提示：本次会话启动失败：${message}。请检查设备与版本后重试。`
    const runtimeType = params.runtimeType ?? 'unknown'
    const timestamp = Date.now()
    const writer = new SessionMessageWriter(
      params.sessionId,
      join(taskSessionsDir(params.taskId), `${params.sessionId}.sqlite`),
    )
    try {
      writer.append(
        {
          runtimeType,
          kind: 'raw',
          contentType: 'error',
          refSeq: null,
          content: JSON.stringify({ code: 'PREPARE_FAILED', message, notice }),
          createdAt: timestamp,
        },
        [
          {
            runtimeType,
            kind: 'normalized',
            contentType: SESSION_TERMINATED,
            refSeq: null,
            content: JSON.stringify({
              reason: 'dead',
              code: 'PREPARE_FAILED',
              message,
              notice,
            }),
            createdAt: timestamp,
          },
        ],
      )
    } finally {
      writer.close()
    }
  } catch (error) {
    console.error(
      `[session-manager] prepare failure notice persist failed for session ${params.sessionId}:`,
      error,
    )
  }
}

/** 取错误链最内层（原始）的 message：prepare 包装层只保留 reason，根因在 cause。 */
function rootErrorMessage(error: unknown): string {
  const seen = new Set<unknown>()
  let current: unknown = error
  let message = ''
  while (current instanceof Error && !seen.has(current)) {
    seen.add(current)
    if (current.message) message = current.message
    current = (current as { cause?: unknown }).cause
  }
  return message || String(error)
}

export function createSessionComposition(options: SessionCompositionOptions): {
  manager: SessionManager
} {
  const deliveryContexts = new Map<number, ActiveDeliveryContext>()
  const reconcileReferencedRepos = options.reconcileReferencedRepos ?? reconcileReferencedRepoDirs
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
      const repoIds = new Set(contents.flatMap(extractMentionedRepoIds))
      // metadata-only：只对 user 作者事件新提到、catalog 里还没有的凭证触发一次刷新；
      // Agent 的 @ 不触发；查过的 id 记入 checkedCredentialIds，避免被逼反复刷新。
      const pendingCredentialIds = selectCredentialIdsToRefresh({
        events,
        knownCredentialIds: active.context.credentials,
        checkedCredentialIds: active.checkedCredentialIds,
      })
      const missingRepoIds = [...repoIds].filter(
        (repoId) =>
          !active.resolvedRepoMentions.has(repoId) ||
          isRetryableFailure(active.repoFailures.get(repoId) ?? 'invalid_config'),
      )
      if (pendingCredentialIds.length === 0 && missingRepoIds.length === 0) return
      for (const credentialId of pendingCredentialIds) active.checkedCredentialIds.add(credentialId)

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
      // 上下文刷新时同样回收不再授权的引用库目录：失权后不必等下一次全量 prepare。
      reconcileReferencedRepos(
        active.request.taskId,
        new Set(context.referencedRepos.map((repo) => repo.id)),
      )
      // metadata-only：把最新 catalog 的凭证元数据节点补进上下文，绝不拉密钥/写盘。
      for (const entry of context.credentialCatalog ?? [])
        active.context.credentials.set(entry.credentialId, formatCredentialAvailableContext(entry))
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
        const materialized = await materializeReferencedRepo(context, repo, active.signal)
        active.context.referencedRepos.set(repoId, materialized.node)
        if (materialized.failure) active.repoFailures.set(repoId, materialized.failure)
        else active.repoFailures.delete(repoId)
        active.resolvedRepoMentions.add(repoId)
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
    onUserIdentities: (sessionId, identities) => {
      const active = deliveryContexts.get(sessionId)
      if (!active) return
      for (const identity of identities) active.context.userNames.set(identity.id, identity.name)
    },
    onTaskUsers: (sessionId, users) => {
      const active = deliveryContexts.get(sessionId)
      if (!active) return
      active.context.ownerUserId = users.ownerUserId
      active.context.creatorUserId = users.createdByUserId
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

  const credentialUse = async (
    sessionId: number,
    credentialId: number,
  ): Promise<CredentialUseResult> => {
    const active = deliveryContexts.get(sessionId)
    if (!active) throw new RpcError('SessionNotFound', `会话 ${sessionId} 未运行，无法取用凭证`)
    const fetched = await configuredClient(options).materializeCredential(sessionId, credentialId)
    await options.materialize(active.request, fetched, active.signal)
    const credentialRoot = join(options.credentialRoot, String(sessionId), String(credentialId))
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

  /**
   * ensure 没有 entry 时的恢复分类：有未收口 turn（要续跑）或有未消费 Task Event（要投递）
   * 才物化 runtime；两者都没有就 no-op，避免 daemon 重启时把所有 idle 会话一起拉起。
   * 判定只读，不推进水位、不物化附件。
   */
  const classifyRecovery = async (request: EnsureSessionRequest): Promise<boolean> => {
    if (shouldContinueAfterRestart(request.sessionId, request.taskId)) return true
    try {
      const checkpoint = getSessionCheckpoint(options.db, request.sessionId)
      const page = await configuredClient(options).catchUpTaskEvents(
        request.sessionId,
        checkpoint?.lastConsumedEventId ?? 0,
        1,
      )
      return page.items.length > 0
    } catch (error) {
      console.error(`[recovery] task event classification failed for ${request.sessionId}:`, error)
      return true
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
        const referencedRepos = await materializeReferencedRepoNodes(
          materialization.context,
          reconcileReferencedRepos,
        )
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
              ownerUserId: null,
              creatorUserId: null,
              credentials: new Map<number, string>(
                (context.credentialCatalog ?? []).map((entry) => [
                  entry.credentialId,
                  formatCredentialAvailableContext(entry),
                ]),
              ),
              referencedRepos: referencedRepos.nodes,
              repoCredentials: new Map(
                context.referencedRepos.map((repo) => [repo.id, repo.credentialIds]),
              ),
            }
            deliveryContexts.set(sessionId, {
              request,
              context: deliveryContext,
              checkedCredentialIds: new Set<number>(),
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
    credentialUse,
    onSessionClosing: (sessionId) => {
      deliveryContexts.delete(sessionId)
      // 会话终态清理物化目录；resume 后需重新 credential use。
      void rm(join(options.credentialRoot, String(sessionId)), {
        recursive: true,
        force: true,
      }).catch(() => undefined)
      void coordinator.close(sessionId)
    },
    resolveLiveBuffer: (sessionId) => options.registry.getStreamBuffer(sessionId),
    resolveCheckpoint: (sessionId) => getSessionCheckpoint(options.db, sessionId),
    classifyRecovery,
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
