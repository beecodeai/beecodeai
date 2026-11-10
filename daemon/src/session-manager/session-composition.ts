import { randomUUID } from 'node:crypto'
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
import { createBriefingDueCandidateHandler } from '../services/briefing-due'
import {
  type ContextResetCandidate,
  createContextResetCandidateHandler,
} from '../services/context-reset-candidate'
import { selectCredentialIdsToRefresh } from '../services/delivery-refresh'
import {
  formatCredentialAvailableContext,
  formatReferencedRepoContext,
  formatReferencedRepoError,
} from '../services/event-delivery-context'
import type { FirstPromptContext } from '../services/event-first-prompt'
import { cloneFailureReason } from '../services/git-command'
import {
  buildReplyReminder,
  clearReplyReminderPending,
  observeReplyReminderEvents,
  updateReplyReminderMembers,
} from '../services/reply-reminder'
import { startDriver } from '../services/runtime-session-factory'
import {
  taskReferencedRepoDir,
  taskReferencedReposDir,
  taskSessionsDir,
  taskWorkdir,
} from '../services/task-paths'
import { cloneRepo, prepareWorkdir, prepareWorkdirForAgent } from '../services/workdir'
import { buildWorkerInitialization } from '../services/worker-initialization'
import { CONTEXT_RELOAD_TOKEN_BUDGET } from '../session/context-reset'
import { SESSION_TERMINATED } from '../session/control-facts'
import { SessionMessageReader, SessionMessageWriter } from '../session/message-store/sqlite-store'
import type { SessionRegistry } from '../session/registry'
import {
  RESTART_CONTINUATION_PROMPT,
  shouldContinueFromFacts,
} from '../session/restart-continuation'
import { extractMentionedRepoIds } from '../utils/markdown-mentions'
import { isGitLike } from '../utils/repo-type'
import { requestContextReset } from './context-reset-request'
import { type CatchUpOutcome, EventAdmissionCoordinator } from './event-admission-coordinator'
import { openManagedRuntime } from './managed-runtime-adapter'
import {
  classifyReplyBarrier,
  collectReplyBarrierSelection,
  formatHeldReply,
} from './reply-barrier'
import {
  classifyServerResourceError,
  materializeResource,
  ResourceMaterializationError,
  resourceFailureMessage,
} from './resource-materialization'
import { ServerRequestError, SessionServerClient } from './server-client'
import {
  type CredentialUseResult,
  type EnsureSessionRequest,
  type RepoUseParams,
  type RepoUseResult,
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
  pruneCredentials?: Parameters<typeof createSessionPrepare>[0]['pruneCredentials']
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

/**
 * 代码库未就绪的统一文案。
 *
 * 首提示词的「准备状态」与会话消息里的系统通知共用这一份字符串——错误信息主要是给
 * Agent 看的，会话详情页面向的是来排查问题的技术用户，两边说同一句话即可。
 *
 * 只说「可能是空白或旧内容」：clone 失败时目录可能被保留为旧内容，不一定是空目录；
 * 反过来也不能承诺「代码可用」。
 */
export function repoPreparationWarning(reason: string): string {
  const cause = reason.trim() || '未知错误'
  return `代码库未就绪（原因：${cause}），当前工作目录可能是空白或旧内容；具体错误见 daemon 日志。`
}

export async function prepareExecutionWorkdir(
  context: Awaited<ReturnType<SessionServerClient['getExecutionContext']>>,
  prepareManagedRoot: typeof prepareWorkdir = prepareWorkdir,
  prepareRepository: typeof prepareWorkdirForAgent = prepareWorkdirForAgent,
): Promise<{ path: string; warning?: string }> {
  const expectedRoot = taskWorkdir(context.task.id, context.agent.id)
  const preparedRoot = await prepareManagedRoot(context.agent.id, context.task.id)
  if (preparedRoot !== expectedRoot) throw new Error('Managed workdir root mismatch')
  const repo = context.repo
  if (!isGitLike(repo.repoType)) return { path: preparedRoot }
  if (!repo.gitUrl || !repo.branch)
    return {
      path: preparedRoot,
      warning: '代码库配置无效，当前工作目录可能是已有旧内容或空白目录。',
    }
  const gitUrl = repo.gitUrl
  const branch = repo.branch
  // 真实原因要在最后一次尝试后仍然可用，materializeResource 只回 reason 枚举，所以在这里接住。
  let failureReason = ''
  const prepared = await materializeResource(async () => {
    const errors = await prepareRepository(preparedRoot, {
      id: repo.id,
      gitUrl,
      branch,
      allowInitScript: repo.allowInitScript,
      workdirCacheJson: repo.workdirCacheJson,
    })
    if (errors.length > 0) {
      failureReason = cloneFailureReason(errors[0] ?? '')
      throw new ResourceMaterializationError('network', true)
    }
  })
  if (prepared.status === 'failed') {
    await rm(`${preparedRoot}.tmp`, { recursive: true, force: true })
    return { path: preparedRoot, warning: repoPreparationWarning(failureReason) }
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

/**
 * 引用库节点 = 纯格式化，启动时不做任何物化。
 * - git：只给元数据与按需取用命令（beecodeai repo use --id N），需要时由 Agent 取用；
 * - local_path：本机路径可直接读，给 path；
 * - 主库为 null（无库任务）时没有可跳过的节点；
 * - 主库跳过，避免重复节点。
 * 投影不做权限过滤（负责人 236858）；权限在 Agent 取用时的 repo/get 判定。
 */
function formatReferencedRepoNodes(context: ExecutionContext): Map<number, string> {
  const nodes = new Map<number, string>()
  for (const repo of context.referencedRepos) {
    if (repo.id === context.repo?.id) continue
    nodes.set(repo.id, formatReferencedRepoNode(repo))
  }
  return nodes
}

function formatReferencedRepoNode(repo: ReferencedRepo): string {
  if (repo.repoType === 'empty') return formatReferencedRepoError(repo.id, '没有可读取的代码')
  if (repo.repoType === 'local_path') {
    if (!repo.localPath) return formatReferencedRepoError(repo.id, '代码库配置无效')
    return formatRepoNode(repo, repo.localPath)
  }
  if (!isGitLike(repo.repoType) || !repo.gitUrl || !repo.branch)
    return formatReferencedRepoError(repo.id, '代码库配置无效')
  return formatReferencedRepoContext({
    repo: {
      id: repo.id,
      gitUrl: repo.gitUrl,
      branch: repo.branch,
      description: repo.description,
    },
  })
}

/**
 * 按需物化单个引用库（daemon/session/repoUse 的核心）。
 * - git：clone 到任务级 `tasks/<taskId>/referenced-repos/<repoId>`，复用同源 clone 与 repo 锁；
 *   只读引用，显式 allowInitScript:false、workdirCacheJson:null（不执行 init.sh / Workdir Cache）。
 * - local_path：仅本机绑定的库，直接返回本机路径。
 * - 只有 git/local_path/empty 三种来源；empty 没有可读取的代码，不物化。
 * 元数据来自 CLI 先行的 repo/get（权限门在 Server）；Daemon 只做本机执行、不判权。
 */
export async function materializeRepoUse(
  taskId: number,
  params: RepoUseParams,
  computerId: number | null,
): Promise<RepoUseResult> {
  if (params.repoType === 'empty') throw new RpcError('InvalidParams', '没有可读取的代码')
  if (params.repoType === 'local_path') {
    if (!params.localPath) throw new RpcError('InvalidParams', '代码库配置无效')
    if (computerId === null || params.computerId !== computerId)
      throw new RpcError('PermissionDenied', '该代码库绑定在其他电脑上，不能在本机取用')
    return { repoId: params.repoId, name: params.name, path: params.localPath }
  }
  if (!isGitLike(params.repoType) || !params.gitUrl || !params.branch)
    throw new RpcError('InvalidParams', '代码库配置无效')
  const target = taskReferencedRepoDir(taskId, params.repoId)
  mkdirSync(taskReferencedReposDir(taskId), { recursive: true })
  const error = await cloneRepo(target, {
    id: params.repoId,
    gitUrl: params.gitUrl,
    branch: params.branch,
    allowInitScript: false,
    workdirCacheJson: null,
  })
  if (error || !existsSync(target))
    // 用户要能据此行动：去掉 "failed with exit code N:" 这类原文前缀，只留原因。
    throw new RpcError(
      'RepoUseFailed',
      `代码库物化失败：${error ? cloneFailureReason(error) : '克隆后目录不存在'}`,
    )
  return { repoId: params.repoId, name: params.name, path: realpathSync(target) }
}

interface MutableDeliveryContext {
  agentNames: Map<number, string>
  userNames: Map<number, string>
  taskTitles: Map<number, string>
  ownerUserId: number | null
  creatorUserId: number | null
  /** 任务当前在岗 Agent；onAgentIds 随每页 catch-up 刷新。 */
  agentIds: number[]
  credentials: Map<number, string>
  referencedRepos: Map<number, string>
}

interface ActiveDeliveryContext {
  request: EnsureSessionRequest
  context: MutableDeliveryContext
  /** 本会话「已查过且 catalog 中仍不存在」的凭证 id：避免 Agent @ 任意 id 逼 Server 反复刷新。 */
  checkedCredentialIds: Set<number>
  /** 已处理过的事件提到库：不再触发上下文刷新。 */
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

/**
 * 代码库未就绪时写一条会话消息，供会话详情页展示。
 *
 * 复用 SDK 的 system notification（会话详情页已有的「系统提示块」）：前端零改动，
 * headline 取 text、priority=immediate 走 warning 并默认展开，展开后是整条 JSON。
 *
 * raw 行用 contentType 'error'（不是 control_fact），避免影响重启续跑判定。
 */
export function persistRepoPreparationNotice(params: {
  sessionId: number
  taskId: number
  runtimeType: string
  text: string
}): void {
  try {
    const timestamp = Date.now()
    const runtimeType = params.runtimeType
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
          content: JSON.stringify({ code: 'REPO_NOT_READY', message: params.text }),
          createdAt: timestamp,
        },
        [
          {
            runtimeType,
            kind: 'normalized',
            contentType: 'sdk_message',
            refSeq: null,
            content: JSON.stringify({
              type: 'system',
              subtype: 'notification',
              key: 'repo_not_ready',
              text: params.text,
              priority: 'immediate',
              uuid: randomUUID(),
              sessionId: String(params.sessionId),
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
      `[session-manager] repo preparation notice persist failed for session ${params.sessionId}:`,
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

/**
 * turn 终态后的回复提醒判定：先追平本会话事件流，再决定是否入队提醒。
 * 不在终态投影里等待；追平失败/超时/新 turn 已开始时放弃本次提醒。
 */
export function createReplyReminderCandidateHandler(options: {
  registry: Pick<SessionRegistry, 'get'>
  catchUp: (sessionId: number, deadlineMs: number) => Promise<CatchUpOutcome>
  deadlineMs: number
}): (sessionId: number) => void {
  return (sessionId) => {
    const entry = options.registry.get(sessionId)
    if (!entry || entry.turnQueue.isClosed()) return
    const batchesDrained = entry.batchesDrained
    void options
      .catchUp(sessionId, options.deadlineMs)
      .then((outcome) => {
        if (outcome !== 'ok') {
          console.info(
            JSON.stringify({
              component: 'reply-reminder',
              kind: 'skipped',
              sessionId,
              reason: outcome,
            }),
          )
          return
        }
        // 以下检查与入队必须是同一段同步代码，中间不能有 await。
        if (entry.turnQueue.isClosed() || !entry.turnQueue.isEmpty()) return
        if (entry.batchesDrained !== batchesDrained) return
        const reminder = buildReplyReminder(entry)
        if (!reminder) return
        try {
          entry.turnQueue.push({
            kind: 'synthetic-prompt',
            text: reminder,
            source: 'reply-reminder',
          })
          // 这一批已经提醒过；之后新到的事件才形成下一次提醒。
          clearReplyReminderPending(entry)
        } catch {
          // turnQueue 与 close 竞争；提醒是 best-effort。
        }
      })
      .catch((error) => {
        console.error('[reply-reminder] catch-up failed', error)
      })
  }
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
        (repoId) => !active.resolvedRepoMentions.has(repoId),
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
          active.resolvedRepoMentions.add(repoId)
        }
        return
      }
      const context = refreshed.value
      if (active.signal.aborted) throw new DOMException('Session preparation aborted', 'AbortError')
      // metadata-only：把最新 catalog 的凭证元数据节点补进上下文，绝不拉密钥/写盘。
      for (const entry of context.credentialCatalog ?? [])
        active.context.credentials.set(entry.credentialId, formatCredentialAvailableContext(entry))
      // 刷新只补引用库的提示节点，不做克隆；git 库按需由 Agent 执行 repo use 取用。
      for (const repoId of missingRepoIds) {
        const repo = context.referencedRepos.find((candidate) => candidate.id === repoId)
        if (!repo) {
          active.context.referencedRepos.set(
            repoId,
            formatReferencedRepoError(repoId, resourceFailureMessage('not_found')),
          )
          active.resolvedRepoMentions.add(repoId)
          continue
        }
        if (repo.id !== context.repo?.id)
          active.context.referencedRepos.set(repoId, formatReferencedRepoNode(repo))
        active.resolvedRepoMentions.add(repoId)
      }
    },
    queueForSession: (sessionId) => options.registry.get(sessionId)?.turnQueue,
    onAgentIds: (sessionId, agentIds) => {
      const entry = options.registry.get(sessionId)
      if (entry) updateReplyReminderMembers(entry, agentIds)
      // 标注与提醒必须同源：否则任务中途加/减 Agent 后，mention-targets 会用旧快照。
      const active = deliveryContexts.get(sessionId)
      if (active) active.context.agentIds = [...agentIds]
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
    onTaskIdentities: (sessionId, identities) => {
      const active = deliveryContexts.get(sessionId)
      if (!active) return
      for (const identity of identities) active.context.taskTitles.set(identity.id, identity.title)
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
      // 屏障分页也登记身份：held-reply 正文里的任务/Agent 引用同样要有标题与名称
      onPage: (page) => coordinator.registerPage(sessionId, page),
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
      // 与正常投递同源：先物化 delivery context，再格式化。
      text = await formatHeldReply({
        pending: classification.pending,
        agentId,
        isSoleAgent: collection.agentIds.length === 1,
        context: active.context,
        request: active.request,
        materializeDeliveryContext: (request, events) =>
          coordinator.materializeDeliveryContext(request, events),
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

  const credentialCleanup = async (taskId: number, credentialId: number): Promise<number> => {
    let cleaned = 0
    for (const sessionId of options.registry.listActiveIds()) {
      const entry = options.registry.get(sessionId)
      if (entry?.taskId !== taskId) continue
      await options.cleanupCredential?.(sessionId, credentialId)
      cleaned += 1
    }
    return cleaned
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

  // 候选处理器在 manager 之后创建；会话关闭回调先捕获它，用可选链避免时序问题。
  let contextResetCandidate: ContextResetCandidate | undefined
  manager = new SessionManager({
    prepare: createSessionPrepare({
      server,
      preflight: (request) => resumableRuntimeId(options, request.sessionId),
      materialize: options.materialize,
      rollback: options.rollback,
      cleanupCredential: options.cleanupCredential,
      pruneCredentials: options.pruneCredentials,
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
              taskTitles: new Map(),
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
              async (resetSessionId) => {
                const entry = options.registry.get(resetSessionId)
                if (!entry) return { kind: 'failed', reason: 'session entry missing' }
                return requestContextReset(configuredClient(options), {
                  sessionId: resetSessionId,
                  compactionCount: options.registry.compactionCount(resetSessionId),
                  // runtime/model 窗口未在本 seam 暴露，暂为 null（见 PR 说明）。
                  contextWindow: null,
                  reloadEstimate: CONTEXT_RELOAD_TOKEN_BUDGET,
                })
              },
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
