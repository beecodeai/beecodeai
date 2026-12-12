/**
 * 会话的事件投递上下文与 catch-up 协调。
 *
 * 每个活动会话持有一份投递上下文（身份/凭证/引用库/owner 等），catch-up 拉页时按需刷新
 * metadata（不拉密钥、不克隆），并把事件推进 per-session 队列。readUnread 负责 steer/queue
 * 两种 runtime 的「未读回复」拦截判定。
 */

import {
  advanceConsumedEventId,
  getOrCreateSessionCheckpoint,
  lowerConsumedEventId,
} from '../db/session-checkpoints'
import { selectCredentialIdsToRefresh } from '../services/delivery-refresh'
import {
  formatCredentialAvailableContext,
  formatReferencedRepoError,
} from '../services/event-delivery-context'
import { observeReplyReminderEvents, updateReplyReminderMembers } from '../services/reply-reminder'
import { extractMentionedRepoIds } from '../utils/markdown-mentions'
import { EventAdmissionCoordinator } from './event-admission-coordinator'
import {
  classifyReplyBarrier,
  collectReplyBarrierSelection,
  formatHeldReply,
} from './reply-barrier'
import {
  classifyServerResourceError,
  materializeResource,
  resourceFailureMessage,
} from './resource-materialization'
import type { SessionServerClient } from './server-client'
import { fetchPageLoweringWatermark } from './session-catch-up'
import type { SessionCompositionOptions } from './session-composition'
import type { SessionManager } from './session-manager'
import type { EnsureSessionRequest, SessionUnread } from './session-manager-contract'

export interface MutableDeliveryContext {
  agentNames: Map<number, string>
  userNames: Map<number, string>
  programTokenNames: Map<number, string>
  taskTitles: Map<number, string>
  /** 本任务 workfile 的本机绝对路径（ref → path）；只用于投递视图补路径，不落消息正文。 */
  workfiles: Map<string, string>
  ownerUserId: number | null
  creatorUserId: number | null
  /** 任务当前在岗 Agent；onAgentIds 随每页 catch-up 刷新。 */
  agentIds: number[]
  credentials: Map<number, string>
  referencedRepos: Map<number, string>
}

export interface ActiveDeliveryContext {
  request: EnsureSessionRequest
  context: MutableDeliveryContext
  /** 本会话「已查过且 catalog 中仍不存在」的凭证 id：避免 Agent @ 任意 id 逼 Server 反复刷新。 */
  checkedCredentialIds: Set<number>
  /** 已处理过的事件提到库：不再触发上下文刷新。 */
  resolvedRepoMentions: Set<number>
  signal: AbortSignal
}

export interface SessionDeliveryDeps {
  options: SessionCompositionOptions
  /** 延迟取 manager：协调器的失败回调在 manager 创建之后才会触发。 */
  getManager(): SessionManager | undefined
  client(): SessionServerClient
  runtimeSupportsMidTurnInput(runtimeType: string): boolean
  isTerminalAuthError(error: unknown): boolean
  formatReferencedRepoNode(repo: {
    id: number
    repoType: string
    gitUrl: string | null
    branch: string | null
    description: string | null
    localPath: string | null
  }): string
}

export function createSessionDelivery(deps: SessionDeliveryDeps): {
  deliveryContexts: Map<number, ActiveDeliveryContext>
  server: {
    getExecutionContext: (
      request: Parameters<SessionServerClient['getExecutionContext']>[0],
    ) => Promise<Awaited<ReturnType<SessionServerClient['getExecutionContext']>>>
    materializeCredential: (
      sessionId: number,
      credentialId: number,
    ) => Promise<Awaited<ReturnType<SessionServerClient['materializeCredential']>>>
    materializeProvider: (
      sessionId: number,
      providerId: number,
    ) => Promise<Awaited<ReturnType<SessionServerClient['materializeProvider']>>>
  }
  coordinator: EventAdmissionCoordinator
  readUnread(sessionId: number): Promise<SessionUnread>
} {
  const { options } = deps
  const deliveryContexts = new Map<number, ActiveDeliveryContext>()
  const server = {
    getExecutionContext: (request: Parameters<SessionServerClient['getExecutionContext']>[0]) =>
      deps.client().getExecutionContext(request),
    materializeCredential: (sessionId: number, credentialId: number) =>
      deps.client().materializeCredential(sessionId, credentialId),
    materializeProvider: (sessionId: number, providerId: number) =>
      deps.client().materializeProvider(sessionId, providerId),
  }
  const coordinator = new EventAdmissionCoordinator({
    persistedCursor: (sessionId) =>
      getOrCreateSessionCheckpoint(options.db, sessionId).lastConsumedEventId,
    // 每次抓取都校验水位：运行中遇到服务端回退时把游标下调并重取，否则新事件会被
    // `id > 游标` 过滤掉，会话静默停住（ensure 此时返回 already_exists，不会重新分类）。
    fetchPage: ({ sessionId, afterEventId }) =>
      fetchPageLoweringWatermark({
        sessionId,
        afterEventId,
        limit: 100,
        fetchPage: (sid, after, limit) => deps.client().catchUpTaskEvents(sid, after, limit),
        lower: (sid, watermark) => lowerConsumedEventId(options.db, sid, watermark),
        log: (line) => console.info(line),
      }),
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
            return await deps.client().getExecutionContext(request)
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
          active.context.referencedRepos.set(repoId, deps.formatReferencedRepoNode(repo))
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
    onProgramTokenIdentities: (sessionId, identities) => {
      const active = deliveryContexts.get(sessionId)
      if (!active) return
      for (const identity of identities)
        active.context.programTokenNames.set(identity.id, identity.name)
    },
    onTaskIdentities: (sessionId, identities) => {
      const active = deliveryContexts.get(sessionId)
      if (!active) return
      for (const identity of identities) active.context.taskTitles.set(identity.id, identity.title)
    },
    onWorkfiles: (sessionId, workfiles) => {
      const active = deliveryContexts.get(sessionId)
      if (!active) return
      for (const workfile of workfiles)
        active.context.workfiles.set(workfile.ref, workfile.canonicalPath)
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
    isTerminalError: deps.isTerminalAuthError,
    onError: (sessionId, error) => {
      console.error(`[event-catch-up] session ${sessionId} failed`)
      if (deps.isTerminalAuthError(error)) void deps.getManager()?.failRuntime(sessionId)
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
      fetchPage: (cursor) => deps.client().catchUpTaskEvents(sessionId, cursor, 100),
      // 屏障分页也登记身份：held-reply 正文里的任务/Agent 引用同样要有标题与名称
      onPage: (page) => coordinator.registerPage(sessionId, page),
    })
    const runtimeSupportsSteer =
      checkpoint.runtimeType !== null && deps.runtimeSupportsMidTurnInput(checkpoint.runtimeType)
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

  return { deliveryContexts, server, coordinator, readUnread }
}
