import { existsSync } from 'node:fs'

import type { SessionCheckpoint } from '../db/session-checkpoints'
import { RpcError } from '../errors'
import type {
  RuntimeContextUsageResult,
  SessionContextUsage,
  SessionRuntimeInfo,
} from '../runtime/interface'
import { contextUsageFromRuntimeUsage, runtimeInfoFromContextUsage } from '../runtime/runtime-info'
import { cleanupTaskStorage, TaskCleanupError } from '../services/task-cleanup'
import type { SequencedEvent, SessionStreamBuffer } from '../session/buffer'
import type { SessionMessageEvent } from '../session/message-event'
import { sequencedEventToSessionMessageEvent } from '../session/message-event'
import { ControlFactSchema } from '../session/message-projector'
import { SessionMessageReader } from '../session/message-store/sqlite-store'
import type { NormalizedSessionMessage } from '../session/message-store/types'
import { normalizedSessionMessageToSequencedEvent } from '../session/normalized-message-event'
import { shouldRecoverResourceKill } from '../session/restart-continuation'
import type { RepoType } from '../utils/repo-type'
import { ManagedRuntimeTerminatedError } from './managed-runtime-adapter'
import { RecoveryTargetEndedError } from './session-prepare'

export type PublicSessionStatus =
  | 'not_running'
  | 'preparing'
  | 'idle'
  | 'turn_running'
  | 'turn_error'
  | 'background_running'
  | 'ended'
  | 'failed'

type SessionStatusCheckpoint = Omit<SessionCheckpoint, 'sessionId'> | null

export interface PreparedRuntime {
  workdir: string
  runtimeType?: string
  close(reason: string): Promise<void>
  interrupt?(): Promise<void>
  getContextUsage?(): Promise<RuntimeContextUsageResult>
  getRuntimeInfo?(): Promise<SessionRuntimeInfo>
  status(): 'idle' | 'turn_running' | 'turn_error' | 'background_running'
  /** Runtime 已进入不可逆的关闭边界；此时 ensure 不能回答 already_exists。 */
  isClosing?(): boolean
}

export interface EnsureSessionRequest {
  sessionId: number
  taskId: number
  agentId: number
  /** Daemon 本地资源熔断恢复：prepare 时校验任务/Agent 仍有效（内部字段，不走服务端协议）。 */
  recovery?: boolean
}

export interface EnsureSessionOptions {
  /** 跳过恢复分类，直接物化 runtime（Daemon 本地资源熔断恢复用）。 */
  force?: boolean
}

export interface StopSessionRequest {
  sessionId: number
  reason: string
}

interface SessionEntry extends EnsureSessionRequest {
  state: 'preparing' | 'active' | 'stopping' | 'terminal'
  runtime: PreparedRuntime | null
  background: Promise<void>
  stopPromise: Promise<{ status: 'stopped' }> | null
  abort: AbortController
  stoppingTerminal: 'ended' | 'failed' | null
  terminal: null | {
    lastStatus: 'ended' | 'failed'
    endedAt: number
    endedReason: string
    /** 资源熔断/停滞恢复中：status() 对外报 preparing，直到重启或收敛。 */
    recoveryPending?: boolean
  }
}

export interface SessionUnread {
  text: string
  count: number
  /** gating 事件中已进入 runtime 上下文（id <= durable 水位）的数量；这些不重复打印正文。 */
  injectedCount: number
  throughEventId: number
}

export interface CredentialUseResult {
  credentialId: number
  name: string
  instructions: string
  envKeys: string[]
  envFile: string | null
  files: Array<{ name: string; path: string }>
}

/** repoUse 请求：元数据由 CLI 先行的 repo/get（Server 权限门）提供。 */
export interface RepoUseParams {
  repoId: number
  name: string
  repoType: RepoType
  gitUrl: string | null
  branch: string | null
  localPath: string | null
  computerId: number | null
}

export interface RepoUseResult {
  repoId: number
  name: string
  path: string
}

export interface SessionManagerOptions {
  prepare(request: EnsureSessionRequest, signal: AbortSignal): Promise<PreparedRuntime>
  now?: () => number
  onStatusChanged?(sessionId: number, status: PublicSessionStatus): void
  onEventsAvailable?(request: EnsureSessionRequest): void
  /**
   * prepare 失败（非用户主动停止）时回调，用于把失败原因落成会话内的服务消息。
   * 实现必须自行兜底、不得抛出，否则会打断 failed 终态的收口路径。
   */
  onPrepareFailed?(request: EnsureSessionRequest, error: unknown): void
  readUnread?(sessionId: number): Promise<SessionUnread>
  /** 登记「本轮结束后重置」：只写会话内存标记，不结束会话。 */
  requestReset?(sessionId: number): void
  credentialUse?(sessionId: number, credentialId: number): Promise<CredentialUseResult>
  credentialCleanup?(taskId: number, credentialId: number): Promise<number>
  repoUse?(sessionId: number, params: RepoUseParams): Promise<RepoUseResult>
  onSessionClosing?(sessionId: number): void
  resolveMessageStorePath?(sessionId: number, relationship?: EnsureSessionRequest): Promise<string>
  resolveLiveBuffer?(sessionId: number): SessionStreamBuffer | undefined
  resolveGitStatus?(sessionId: number, relationship?: EnsureSessionRequest): Promise<unknown>
  resolveWorkdir?(sessionId: number, relationship?: EnsureSessionRequest): Promise<string>
  resolveCheckpoint?(sessionId: number): SessionCheckpoint | undefined
  /**
   * 恢复前分类：返回 true 表示该会话有真实工作（未收口 turn 或未消费 Task Event），
   * 需要物化 runtime；false 表示可以 no-op 直接确认。未注入时一律按 true（照常 prepare）。
   */
  classifyRecovery?(request: EnsureSessionRequest): Promise<boolean>
  operationDeadlineMs?: number
  messageStoreBusyTimeoutMs?: number
}

function isSqliteLockError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false
  const code = 'code' in error ? String(error.code) : ''
  return code === 'SQLITE_BUSY' || code === 'SQLITE_LOCKED'
}

export class SessionManager {
  private readonly entries = new Map<number, SessionEntry>()
  private readonly messageUsers = new Map<number, number>()
  /** 服务端已请求停止的会话；只用于拦截资源熔断后的自动重启，不拦正常 ensure。 */
  private readonly stoppedSessions = new Set<number>()
  private readonly operationLanes = new Map<number, Promise<void>>()
  private readonly prepare: SessionManagerOptions['prepare']
  private readonly now: () => number
  private accepting = true
  private readonly onStatusChanged: NonNullable<SessionManagerOptions['onStatusChanged']>
  private readonly onEventsAvailable: NonNullable<SessionManagerOptions['onEventsAvailable']>
  private readonly onPrepareFailed?: SessionManagerOptions['onPrepareFailed']
  private readonly readUnreadImpl?: SessionManagerOptions['readUnread']
  private readonly requestResetImpl?: SessionManagerOptions['requestReset']
  private readonly credentialUseImpl?: SessionManagerOptions['credentialUse']
  private readonly credentialCleanupImpl?: SessionManagerOptions['credentialCleanup']
  private readonly repoUseImpl?: SessionManagerOptions['repoUse']
  private readonly onSessionClosing: NonNullable<SessionManagerOptions['onSessionClosing']>
  private readonly resolveMessageStorePath?: SessionManagerOptions['resolveMessageStorePath']
  private readonly resolveLiveBuffer?: SessionManagerOptions['resolveLiveBuffer']
  private readonly resolveGitStatus?: SessionManagerOptions['resolveGitStatus']
  private readonly resolveWorkdir?: SessionManagerOptions['resolveWorkdir']
  private readonly resolveCheckpoint: NonNullable<SessionManagerOptions['resolveCheckpoint']>
  private readonly classifyRecovery?: SessionManagerOptions['classifyRecovery']
  /** 单次操作的结果上限（毫秒）；回复提醒的追平也复用它作为放弃线。 */
  readonly operationDeadlineMs: number
  private readonly messageStoreBusyTimeoutMs: number

  constructor(options: SessionManagerOptions) {
    this.prepare = options.prepare
    this.now = options.now ?? Date.now
    this.onStatusChanged = options.onStatusChanged ?? (() => undefined)
    this.onEventsAvailable = options.onEventsAvailable ?? (() => undefined)
    this.onPrepareFailed = options.onPrepareFailed
    this.readUnreadImpl = options.readUnread
    this.requestResetImpl = options.requestReset
    this.credentialUseImpl = options.credentialUse
    this.credentialCleanupImpl = options.credentialCleanup
    this.repoUseImpl = options.repoUse
    this.onSessionClosing = options.onSessionClosing ?? (() => undefined)
    this.resolveMessageStorePath = options.resolveMessageStorePath
    this.resolveLiveBuffer = options.resolveLiveBuffer
    this.resolveGitStatus = options.resolveGitStatus
    this.resolveWorkdir = options.resolveWorkdir
    this.resolveCheckpoint = options.resolveCheckpoint ?? (() => undefined)
    this.classifyRecovery = options.classifyRecovery
    this.operationDeadlineMs = options.operationDeadlineMs ?? 5_000
    this.messageStoreBusyTimeoutMs = options.messageStoreBusyTimeoutMs ?? 250
  }

  async ensure(
    request: EnsureSessionRequest,
    options: EnsureSessionOptions = {},
  ): Promise<
    | {
        status: 'accepted'
        lastStatus: 'preparing' | 'idle'
        disposition: 'started' | 'noop'
      }
    | {
        status: 'already_exists'
        lastStatus: 'idle' | 'turn_running' | 'turn_error' | 'background_running'
        disposition: 'started'
      }
  > {
    if (!this.accepting)
      throw new RpcError('SessionUnavailable', '会话服务正在关闭，暂时无法创建会话')
    const existing = this.entries.get(request.sessionId)
    if (existing) {
      this.assertSameRelationship(existing, request)
      if (existing.state === 'preparing')
        return { status: 'accepted', lastStatus: 'preparing', disposition: 'started' }
      if (existing.state === 'active' && existing.runtime) {
        // 关闭中的 Runtime 不能再接受 already_exists：此时投递的事件会落到一个
        // 即将结束的 Session（例如中断未收口后立即到达的续跑消息）。让调用方按
        // 既有重试退避，等 Session 真正结束后重新 ensure 并从 checkpoint 恢复。
        if (existing.runtime.isClosing?.()) {
          throw new RpcError('SessionUnavailable', `会话 ${request.sessionId} 正在关闭`)
        }
        return {
          status: 'already_exists',
          lastStatus: existing.runtime.status(),
          disposition: 'started',
        }
      }
      throw new RpcError('SessionUnavailable', `会话 ${request.sessionId} 无法就绪`)
    }

    // 没有 entry：可能只是 daemon 重启后的一次目标态恢复。只有确实有工作
    // （未收口 turn 或未消费 Task Event）才物化 runtime，否则直接确认，保持 idle。
    // force 是 Daemon 本地资源熔断恢复的显式意图，跳过这个分类。
    const hasWork = options.force
      ? true
      : this.classifyRecovery
        ? await this.classifyRecovery(request).catch((error) => {
            console.error(
              `[session-manager] recovery classification failed for ${request.sessionId}:`,
              error,
            )
            return true
          })
        : true
    if (!hasWork) return { status: 'accepted', lastStatus: 'idle', disposition: 'noop' }

    // 普通 ensure 是新的运行意图，清掉历史 stop 标记；recovery ensure 保留标记，
    // 由 restartAfterResourceKill 在 ensure 之后再次检查，避免「检查后、ensure 前」漏 stop。
    if (!request.recovery) this.stoppedSessions.delete(request.sessionId)

    const abort = new AbortController()
    const entry: SessionEntry = {
      ...request,
      state: 'preparing',
      runtime: null,
      background: Promise.resolve(),
      stopPromise: null,
      stoppingTerminal: null,
      terminal: null,
      abort,
    }
    const background = this.runPrepare(entry, abort.signal)
    entry.background = background
    this.entries.set(request.sessionId, entry)
    this.onStatusChanged(request.sessionId, 'preparing')
    return { status: 'accepted', lastStatus: 'preparing', disposition: 'started' }
  }

  private acquireMessageUser(sessionId: number): () => void {
    this.messageUsers.set(sessionId, (this.messageUsers.get(sessionId) ?? 0) + 1)
    let released = false
    return () => {
      if (released) return
      released = true
      const remaining = (this.messageUsers.get(sessionId) ?? 1) - 1
      if (remaining === 0) this.messageUsers.delete(sessionId)
      else this.messageUsers.set(sessionId, remaining)
    }
  }

  private runInOperationLane<T>(sessionId: number, operation: () => Promise<T>): Promise<T> {
    const previous = this.operationLanes.get(sessionId)
    const result = previous ? previous.then(operation) : operation()
    const settled = result.then(
      () => undefined,
      () => undefined,
    )
    this.operationLanes.set(sessionId, settled)
    void settled.finally(() => {
      if (this.operationLanes.get(sessionId) === settled) this.operationLanes.delete(sessionId)
    })
    return result
  }

  private async withOutcomeDeadline<T>(operation: Promise<T>, label: string): Promise<T> {
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      return await Promise.race([
        operation,
        new Promise<never>((_, reject) => {
          timer = setTimeout(
            () => reject(new RpcError('OutcomeUnknown', `${label}：执行结果未知`)),
            this.operationDeadlineMs,
          )
        }),
      ])
    } finally {
      if (timer) clearTimeout(timer)
    }
  }

  async interrupt(sessionId: number): Promise<{ interrupted: true }> {
    const operation = this.runInOperationLane(sessionId, async () => {
      const entry = this.entries.get(sessionId)
      if (entry?.state !== 'active' || !entry.runtime)
        throw new RpcError('SessionUnavailable', `会话 ${sessionId} 未在运行`)
      const status = entry.runtime.status()
      // 后台任务（父 turn 已结束、后台命令/子代理仍在跑）也要允许中断；
      // DSH 适配器的 interrupt 已专门处理这种情况。
      if (status !== 'turn_running' && status !== 'background_running')
        throw new RpcError('SessionUnavailable', `会话 ${sessionId} 没有正在执行的回合`)
      if (!entry.runtime.interrupt)
        throw new RpcError('SessionUnavailable', `会话 ${sessionId} 无法中断`)
      await entry.runtime.interrupt()
      return { interrupted: true as const }
    })
    return this.withOutcomeDeadline(operation, `Interrupt for Session ${sessionId}`)
  }

  closeLocal(
    sessionId: number,
    reason: 'close' | 'abandon',
  ): Promise<{ status: 'stopped' | 'already_stopped' }> {
    const operation = this.runInOperationLane(sessionId, () =>
      this.stopDirect({ sessionId: sessionId, reason }),
    )
    return this.withOutcomeDeadline(operation, `${reason} for Session ${sessionId}`)
  }

  contextUsage(sessionId: number): Promise<SessionContextUsage> {
    const operation = this.runInOperationLane(sessionId, async () => {
      const entry = this.entries.get(sessionId)
      if (entry?.state !== 'active' || !entry.runtime)
        throw new RpcError('SessionUnavailable', `会话 ${sessionId} 未在运行`)
      const usage: RuntimeContextUsageResult = entry.runtime.getContextUsage
        ? await entry.runtime.getContextUsage()
        : {
            status: 'unavailable' as const,
            reason: 'sdk_not_supported' as const,
            message: 'Runtime does not support context usage',
          }
      const runtime =
        entry.runtime.runtimeType ?? this.resolveCheckpoint(sessionId)?.runtimeType ?? 'unknown'
      return contextUsageFromRuntimeUsage(runtime, usage, this.now())
    })
    return this.withOutcomeDeadline(operation, `Context usage for Session ${sessionId}`)
  }

  runtimeInfo(sessionId: number): Promise<SessionRuntimeInfo> {
    const operation = this.runInOperationLane(sessionId, async () => {
      const entry = this.entries.get(sessionId)
      if (entry?.state !== 'active' || !entry.runtime)
        throw new RpcError('SessionUnavailable', `会话 ${sessionId} 未在运行`)
      if (entry.runtime.getRuntimeInfo) return entry.runtime.getRuntimeInfo()
      const runtime =
        entry.runtime.runtimeType ?? this.resolveCheckpoint(sessionId)?.runtimeType ?? 'unknown'
      const usage = entry.runtime.getContextUsage
        ? await entry.runtime.getContextUsage()
        : {
            status: 'unavailable' as const,
            reason: 'sdk_not_supported' as const,
            message: 'Runtime does not support session runtime info',
          }
      return runtimeInfoFromContextUsage(runtime, usage, this.now())
    })
    return this.withOutcomeDeadline(operation, `Runtime info for Session ${sessionId}`)
  }

  workdir(sessionId: number): Promise<string> {
    const preparing = this.entries.get(sessionId)
    const readiness = preparing?.state === 'preparing' ? preparing.background : Promise.resolve()
    const operation = readiness.then(() =>
      this.runInOperationLane(sessionId, async () => {
        if (!this.resolveWorkdir)
          throw new RpcError('SessionNotFound', `会话 ${sessionId} 不存在或不可用`)
        const entry = this.entries.get(sessionId)
        if (entry && (entry.state !== 'active' || !entry.runtime))
          throw new RpcError('SessionUnavailable', `会话 ${sessionId} 未在运行`)
        const relationship = entry
          ? {
              sessionId: entry.sessionId,
              taskId: entry.taskId,
              agentId: entry.agentId,
            }
          : undefined
        return this.resolveWorkdir(sessionId, relationship)
      }),
    )
    return this.withOutcomeDeadline(operation, `Workdir resolution for Session ${sessionId}`)
  }

  gitStatus(sessionId: number): Promise<unknown> {
    const operation = this.runInOperationLane(sessionId, async () => {
      if (!this.resolveGitStatus)
        throw new RpcError('SessionNotFound', `会话 ${sessionId} 不存在或不可用`)
      const entry = this.entries.get(sessionId)
      const relationship = entry
        ? {
            sessionId: entry.sessionId,
            taskId: entry.taskId,
            agentId: entry.agentId,
          }
        : undefined
      return this.resolveGitStatus(sessionId, relationship)
    })
    return this.withOutcomeDeadline(operation, `Git status for Session ${sessionId}`)
  }

  async cleanupTask(taskId: number): Promise<{ status: 'cleaned' | 'already-cleaned' }> {
    const sessionIds = [...this.entries.values()]
      .filter((entry) => entry.taskId === taskId && entry.state !== 'terminal')
      .map((entry) => entry.sessionId)
      .sort((a, b) => a - b)
    let firstError: unknown
    for (const sessionId of sessionIds) {
      try {
        await this.stop({ sessionId, reason: 'task_cleanup' })
      } catch (error) {
        firstError ??= error
      }
    }
    if (firstError) throw firstError
    if (
      [...this.entries.values()].some(
        (entry) => entry.taskId === taskId && entry.state !== 'terminal',
      )
    )
      throw new RpcError('SessionUnavailable', `任务 ${taskId} 仍有正在运行的会话`)
    try {
      return await cleanupTaskStorage(taskId)
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      // 把稳定归类带进 RpcError.data：上层（TaskSweep）据此记录失败原因，不解析 message。
      const data =
        error instanceof TaskCleanupError
          ? { reasonCode: error.reasonCode, reasonMessage: error.reasonMessage }
          : { reasonCode: 'unknown', reasonMessage: message }
      throw new RpcError('TaskCleanupFailed', `任务 ${taskId} 工作目录清理失败：${message}`, data)
    }
  }

  async messages(params: {
    sessionId: number
    afterSeq?: number
    beforeSeq?: number
    limit: number
  }): Promise<{ events: unknown[]; nextCursor: number; hasMore: boolean }> {
    const releaseMessageUser = this.acquireMessageUser(params.sessionId)
    try {
      if (!this.resolveMessageStorePath)
        throw new RpcError('SessionNotFound', `会话 ${params.sessionId} 不存在或不可用`)
      const entry = this.entries.get(params.sessionId)
      const relationship = entry
        ? {
            sessionId: entry.sessionId,
            taskId: entry.taskId,
            agentId: entry.agentId,
          }
        : undefined
      const path = await this.resolveMessageStorePath(params.sessionId, relationship)
      if (!existsSync(path))
        throw new RpcError('MessageStoreNotFound', `会话 ${params.sessionId} 的消息记录不存在`)
      let reader: SessionMessageReader
      try {
        reader = new SessionMessageReader(params.sessionId, path, this.messageStoreBusyTimeoutMs)
      } catch (error) {
        if (isSqliteLockError(error))
          throw new RpcError('OutcomeUnknown', '消息存储被占用，操作结果未知', {
            cause: String(error),
          })
        throw new RpcError('InternalError', '打开消息存储失败', { cause: String(error) })
      }
      try {
        const afterSeq = params.afterSeq
        const forward = afterSeq !== undefined
        const page = forward
          ? reader.listNormalizedRange({
              afterSeq,
              beforeSeq: params.beforeSeq,
              limit: params.limit,
            })
          : reader.listNormalizedPage({
              beforeSeq: params.beforeSeq ?? reader.maxSeq() + 1,
              limit: params.limit,
            })
        const events = page.messages.map((message) => {
          const event = sequencedEventToSessionMessageEvent(
            normalizedSessionMessageToSequencedEvent(message as NormalizedSessionMessage),
          )
          if (!event)
            throw new Error(`normalized message ${message.seq} has no SessionMessageEvent`)
          return event
        })
        return {
          events,
          nextCursor: forward
            ? (page.messages.at(-1)?.seq ?? afterSeq ?? 0)
            : (page.messages.at(0)?.seq ?? params.beforeSeq ?? reader.maxSeq() + 1),
          hasMore: page.hasMore,
        }
      } catch (error) {
        if (error instanceof RpcError) throw error
        if (isSqliteLockError(error))
          throw new RpcError('OutcomeUnknown', '消息存储被占用，操作结果未知', {
            cause: String(error),
          })
        throw new RpcError('InternalError', '读取消息存储失败', { cause: String(error) })
      } finally {
        reader.close()
      }
    } finally {
      releaseMessageUser()
    }
  }

  async openMessageStream(params: { sessionId: number; afterSeq: number }): Promise<{
    events: AsyncIterable<SessionMessageEvent>
    close(): void
  }> {
    const releaseMessageUser = this.acquireMessageUser(params.sessionId)
    if (!this.resolveMessageStorePath) {
      releaseMessageUser()
      throw new RpcError('SessionNotFound', `会话 ${params.sessionId} 不存在或不可用`)
    }
    const entry = this.entries.get(params.sessionId)
    const relationship = entry
      ? {
          sessionId: entry.sessionId,
          taskId: entry.taskId,
          agentId: entry.agentId,
        }
      : undefined
    let path: string
    try {
      path = await this.resolveMessageStorePath(params.sessionId, relationship)
    } catch (error) {
      releaseMessageUser()
      throw error
    }
    if (!existsSync(path)) {
      releaseMessageUser()
      throw new RpcError('MessageStoreNotFound', `会话 ${params.sessionId} 的消息记录不存在`)
    }

    let reader: SessionMessageReader
    try {
      reader = new SessionMessageReader(params.sessionId, path, this.messageStoreBusyTimeoutMs)
    } catch (error) {
      releaseMessageUser()
      if (isSqliteLockError(error))
        throw new RpcError('OutcomeUnknown', '消息存储被占用，操作结果未知', {
          cause: String(error),
        })
      throw new RpcError('InternalError', '打开消息存储失败', { cause: String(error) })
    }

    const buffer = this.resolveLiveBuffer?.(params.sessionId)
    const liveQueue: SequencedEvent[] = []
    const output: SessionMessageEvent[] = []
    const waiters: Array<{
      resolve: (value: IteratorResult<SessionMessageEvent>) => void
      reject: (error: unknown) => void
    }> = []
    let replaying = true
    let closed = false
    let lastSentSeq = params.afterSeq
    const push = (event: SessionMessageEvent) => {
      if (closed || event.seq <= lastSentSeq) return
      lastSentSeq = event.seq
      const waiter = waiters.shift()
      if (waiter) waiter.resolve({ done: false, value: event })
      else output.push(event)
    }
    const listener = (event: SequencedEvent) => {
      if (closed || event.seq <= lastSentSeq) return
      if (replaying) {
        if (liveQueue.length >= 1_024) {
          close()
          return
        }
        liveQueue.push(event)
        return
      }
      try {
        const projected = sequencedEventToSessionMessageEvent(event)
        if (projected) push(projected)
      } catch (error) {
        console.error(`[session-message-stream] live serialization failed: ${String(error)}`)
        close()
      }
    }
    const onBufferError = (error: unknown) => {
      if (closed) return
      closed = true
      buffer?.removeListener(listener)
      buffer?.removeErrorListener(onBufferError)
      buffer?.removeCompletionListener(onBufferCompleted)
      reader.close()
      releaseMessageUser()
      for (const waiter of waiters.splice(0)) waiter.reject(error)
    }
    const close = () => {
      if (closed) return
      closed = true
      buffer?.removeListener(listener)
      buffer?.removeErrorListener(onBufferError)
      buffer?.removeCompletionListener(onBufferCompleted)
      reader.close()
      releaseMessageUser()
      for (const waiter of waiters.splice(0)) waiter.resolve({ done: true, value: undefined })
    }
    const onBufferCompleted = () => close()
    if (buffer && !buffer.completed) {
      buffer.addListener(listener)
      buffer.addErrorListener(onBufferError)
      buffer.addCompletionListener(onBufferCompleted)
    }
    try {
      const replay = reader.listAfter(params.afterSeq, reader.maxSeq())
      for (const message of replay) {
        let sequenced: SequencedEvent | undefined
        if (message.kind === 'normalized') {
          sequenced = normalizedSessionMessageToSequencedEvent(message as NormalizedSessionMessage)
        } else if (message.contentType === 'control_fact') {
          sequenced = {
            sessionId: message.sessionId,
            seq: message.seq,
            timestamp: message.createdAt,
            event: {
              kind: 'control_fact',
              data: ControlFactSchema.parse(message.content),
            },
          }
        }
        if (!sequenced) continue
        const event = sequencedEventToSessionMessageEvent(sequenced)
        // fail-closed 投影：无法映射成 client 事件的 fact（终态事实、未知 fact 类型）直接跳过，
        // 它仍然留在 store 里作为 durable 事实。
        if (!event) continue
        push(event)
      }
      liveQueue.sort((a, b) => a.seq - b.seq)
      for (const event of liveQueue) {
        const projected = sequencedEventToSessionMessageEvent(event)
        if (projected) push(projected)
      }
      replaying = false
      if (!buffer || buffer.completed) close()
    } catch (error) {
      close()
      if (isSqliteLockError(error))
        throw new RpcError('OutcomeUnknown', '消息存储被占用，操作结果未知', {
          cause: String(error),
        })
      throw new RpcError('InternalError', '读取消息存储失败', { cause: String(error) })
    }

    return {
      events: {
        [Symbol.asyncIterator]() {
          return {
            next: () => {
              const event = output.shift()
              if (event) return Promise.resolve({ done: false as const, value: event })
              if (closed)
                return Promise.resolve({
                  done: true as const,
                  value: undefined,
                })
              return new Promise<IteratorResult<SessionMessageEvent>>((resolve, reject) =>
                waiters.push({ resolve, reject }),
              )
            },
            return: async () => {
              close()
              return { done: true as const, value: undefined }
            },
          }
        },
      },
      close,
    }
  }

  relationship(sessionId: number): EnsureSessionRequest {
    const entry = this.entries.get(sessionId)
    if (!entry) throw new RpcError('SessionNotFound', `会话 ${sessionId} 不存在或不可用`)
    return {
      sessionId: entry.sessionId,
      taskId: entry.taskId,
      agentId: entry.agentId,
    }
  }

  eventsAvailable(sessionId: number): { status: 'accepted' } {
    const entry = this.entries.get(sessionId)
    if (!entry || (entry.state !== 'preparing' && entry.state !== 'active'))
      throw new RpcError('SessionNotFound', `会话 ${sessionId} 不存在或不可用`)
    if (entry.state === 'active') {
      this.onEventsAvailable({
        sessionId: entry.sessionId,
        taskId: entry.taskId,
        agentId: entry.agentId,
      })
    }
    return { status: 'accepted' }
  }

  async readUnread(sessionId: number): Promise<SessionUnread> {
    if (!this.readUnreadImpl)
      throw new RpcError('Unavailable', 'Session unread read is unavailable')
    return await this.readUnreadImpl(sessionId)
  }

  async credentialCleanup(taskId: number, credentialId: number): Promise<number> {
    if (!this.credentialCleanupImpl)
      throw new RpcError('SessionUnavailable', 'Session credential cleanup is unavailable')
    return this.credentialCleanupImpl(taskId, credentialId)
  }

  async credentialUse(sessionId: number, credentialId: number): Promise<CredentialUseResult> {
    if (!this.credentialUseImpl)
      throw new RpcError('SessionUnavailable', 'Session credential use is unavailable')
    return await this.runInOperationLane(sessionId, () =>
      this.credentialUseImpl!(sessionId, credentialId),
    )
  }

  async repoUse(sessionId: number, params: RepoUseParams): Promise<RepoUseResult> {
    if (!this.repoUseImpl)
      throw new RpcError('SessionUnavailable', 'Session repo use is unavailable')
    return await this.runInOperationLane(sessionId, () => this.repoUseImpl!(sessionId, params))
  }

  requestReset(sessionId: number): void {
    if (!this.requestResetImpl)
      throw new RpcError('SessionUnavailable', 'Session reset is unavailable')
    this.requestResetImpl(sessionId)
  }

  stop(request: StopSessionRequest): Promise<{ status: 'stopped' | 'already_stopped' }> {
    return this.runInOperationLane(request.sessionId, () => this.stopDirect(request))
  }

  private stopDirect(
    request: StopSessionRequest,
  ): Promise<{ status: 'stopped' | 'already_stopped' }> {
    // 停机/手工关闭都是最终意图：记下标记，资源熔断的自动重启看到就收敛为 ended。
    this.stoppedSessions.add(request.sessionId)
    const entry = this.entries.get(request.sessionId)
    if (!entry) return Promise.resolve({ status: 'already_stopped' })
    if (entry.state === 'terminal') return Promise.resolve({ status: 'already_stopped' })
    if (entry.stopPromise) return entry.stopPromise
    entry.state = 'stopping'
    this.onSessionClosing(entry.sessionId)
    entry.abort.abort()
    const stopping = this.performStop(entry, request.reason)
    entry.stopPromise = stopping
    void stopping.catch(() => {
      if (entry.stopPromise === stopping) entry.stopPromise = null
    })
    return stopping
  }

  observeRuntimeStatus(
    sessionId: number,
    status: 'idle' | 'turn_running' | 'turn_error' | 'background_running',
  ): void {
    const entry = this.entries.get(sessionId)
    if (entry?.state !== 'active' || !entry.runtime) return
    this.onStatusChanged(sessionId, status)
  }

  observeRuntimeTerminal(sessionId: number, reason: string, failed = false): void {
    const entry = this.entries.get(sessionId)
    if (!entry || entry.state === 'terminal' || entry.state === 'stopping') return
    this.onSessionClosing(entry.sessionId)
    entry.runtime = null
    entry.state = 'terminal'
    const protectedTermination = reason === 'resource_killed' || reason === 'stalled'
    entry.terminal = {
      lastStatus: failed || protectedTermination ? 'failed' : 'ended',
      endedAt: this.now(),
      endedReason: failed || protectedTermination ? 'runtime_failed' : 'runtime_ended',
      ...(protectedTermination ? { recoveryPending: true } : {}),
    }
    // 资源熔断/停滞先对外报 preparing：会话正在自动重启；收敛结束或放弃恢复时再报 ended/failed。
    this.onStatusChanged(sessionId, protectedTermination ? 'preparing' : entry.terminal.lastStatus)
  }

  async failRuntime(sessionId: number): Promise<void> {
    const entry = this.entries.get(sessionId)
    if (!entry || entry.state === 'terminal') return
    if (entry.state === 'stopping' && entry.stoppingTerminal !== 'failed') return
    entry.state = 'stopping'
    entry.stoppingTerminal = 'failed'
    this.onSessionClosing(entry.sessionId)
    entry.abort.abort()
    await entry.background
    if (entry.runtime) await entry.runtime.close('runtime_failed')
    this.publishTerminal(entry, 'failed', 'runtime_failed')
  }

  status(sessionIds: number[]): {
    sessions: Array<
      | {
          sessionId: number
          runtimePresent: true
          lastStatus: 'idle' | 'turn_running' | 'turn_error' | 'background_running'
          workdir: string
          checkpoint: SessionStatusCheckpoint
        }
      | {
          sessionId: number
          runtimePresent: false
          lastStatus: 'not_running' | 'preparing' | 'ended' | 'failed'
          endedAt?: number
          endedReason?: string
          checkpoint: SessionStatusCheckpoint
        }
    >
  } {
    return {
      sessions: sessionIds.map((sessionId) => {
        const storedCheckpoint = this.resolveCheckpoint(sessionId)
        const checkpoint = storedCheckpoint
          ? {
              taskId: storedCheckpoint.taskId,
              agentId: storedCheckpoint.agentId,
              runtimeType: storedCheckpoint.runtimeType,
              runtimeSessionId: storedCheckpoint.runtimeSessionId,
              lastConsumedEventId: storedCheckpoint.lastConsumedEventId,
            }
          : null
        const entry = this.entries.get(sessionId)
        if (!entry)
          return {
            sessionId: sessionId,
            runtimePresent: false,
            lastStatus: 'not_running',
            checkpoint,
          }
        if (entry.terminal)
          return {
            sessionId: sessionId,
            runtimePresent: false,
            lastStatus: entry.terminal.recoveryPending ? 'preparing' : entry.terminal.lastStatus,
            endedAt: entry.terminal.endedAt,
            endedReason: entry.terminal.endedReason,
            checkpoint,
          }
        if (entry.runtime)
          return {
            sessionId: sessionId,
            runtimePresent: true,
            lastStatus: entry.runtime.status(),
            workdir: entry.runtime.workdir,
            checkpoint,
          }
        return {
          sessionId: sessionId,
          runtimePresent: false,
          lastStatus: 'preparing',
          checkpoint,
        }
      }),
    }
  }

  beginDrain(): void {
    this.accepting = false
  }

  listSessionIds(): number[] {
    return [...this.entries.keys()].sort()
  }

  listRuntimeSessionIds(): number[] {
    return [...this.entries.values()]
      .filter((entry) => entry.state !== 'terminal')
      .map((entry) => entry.sessionId)
      .sort()
  }

  acknowledgeStatus(sessionId: number, observedStatus: PublicSessionStatus): void {
    const entry = this.entries.get(sessionId)
    if (!entry?.terminal) return
    if (entry.terminal.lastStatus !== observedStatus)
      throw new Error(`Status acknowledgement mismatch for session ${sessionId}`)
    this.entries.delete(sessionId)
  }

  /**
   * 资源熔断/停滞关闭完成后，由 Daemon 本地决定是否自动重启。
   *
   * candidate 的 task/agent 来自关闭前捕获的 registry entry，不依赖 terminal entry
   * 是否还在（preparing 不会被 ack，但保留防御）。判定只读本机 Message Store；
   * 不恢复或 ensure 失败收敛 failed；已请求停止收敛 ended。
   */
  async restartAfterResourceKill(candidate: EnsureSessionRequest): Promise<void> {
    const { sessionId, taskId, agentId } = candidate
    if (this.stoppedSessions.delete(sessionId)) {
      this.convergeTerminal(sessionId, taskId, agentId, 'ended', 'stopped')
      return
    }
    const existing = this.entries.get(sessionId)
    if (existing && existing.state !== 'terminal') return

    let recover = false
    try {
      recover = shouldRecoverResourceKill(sessionId, taskId)
    } catch (error) {
      console.error(
        `[session-manager] resource recovery classification failed for ${sessionId}:`,
        error,
      )
      recover = false
    }
    if (!recover) {
      this.convergeTerminal(sessionId, taskId, agentId, 'failed', 'runtime_failed')
      return
    }

    if (existing) this.entries.delete(sessionId)
    try {
      await this.ensure({ sessionId, taskId, agentId, recovery: true }, { force: true })
    } catch (error) {
      console.error(`[session-manager] resource recovery failed for ${sessionId}:`, error)
      this.convergeTerminal(sessionId, taskId, agentId, 'failed', 'runtime_failed')
      return
    }

    // stop 可能落在「检查标记 → ensure」之间；ensure 后再次检查，停掉刚起来的 entry。
    if (this.stoppedSessions.delete(sessionId)) {
      try {
        await this.stopDirect({ sessionId, reason: 'close' })
      } catch {
        /* best-effort */
      }
    }
  }

  private convergeTerminal(
    sessionId: number,
    taskId: number,
    agentId: number,
    status: 'ended' | 'failed',
    reason: string,
  ): void {
    const entry = this.entries.get(sessionId)
    if (!entry) {
      // ensure 抛错时 entry 已被移除；补一个 terminal entry，让状态上报/ack 正常收口。
      this.entries.set(sessionId, {
        sessionId,
        taskId,
        agentId,
        state: 'terminal',
        runtime: null,
        background: Promise.resolve(),
        stopPromise: null,
        abort: new AbortController(),
        stoppingTerminal: null,
        terminal: {
          lastStatus: status,
          endedAt: this.now(),
          endedReason: reason,
        },
      })
    } else if (entry.terminal) {
      entry.terminal = {
        lastStatus: status,
        endedAt: entry.terminal.endedAt,
        endedReason: reason,
      }
    } else {
      return
    }
    this.onStatusChanged(sessionId, status)
  }

  waitForBackground(sessionId: number): Promise<void> {
    return this.entries.get(sessionId)?.background ?? Promise.resolve()
  }

  private async runPrepare(entry: SessionEntry, signal: AbortSignal): Promise<void> {
    try {
      const runtime = await this.prepare(
        {
          sessionId: entry.sessionId,
          taskId: entry.taskId,
          agentId: entry.agentId,
          ...(entry.recovery ? { recovery: true } : {}),
        },
        signal,
      )
      if (entry.state !== 'preparing') {
        entry.runtime = runtime
        return
      }
      entry.runtime = runtime
      entry.state = 'active'
      this.onStatusChanged(entry.sessionId, runtime.status())
      this.onEventsAvailable({
        sessionId: entry.sessionId,
        taskId: entry.taskId,
        agentId: entry.agentId,
      })
    } catch (error) {
      if (entry.state === 'stopping' && signal.aborted) return
      if (error instanceof RecoveryTargetEndedError) {
        entry.state = 'terminal'
        entry.terminal = {
          lastStatus: 'ended',
          endedAt: this.now(),
          endedReason: 'stopped',
        }
        this.onStatusChanged(entry.sessionId, 'ended')
        return
      }
      entry.state = 'terminal'
      entry.terminal = {
        lastStatus: 'failed',
        endedAt: this.now(),
        endedReason: 'prepare_failed',
      }
      this.onStatusChanged(entry.sessionId, 'failed')
      this.onPrepareFailed?.(entry, error)
    }
  }

  private async performStop(entry: SessionEntry, reason: string): Promise<{ status: 'stopped' }> {
    const endedReason =
      reason === 'computer_deleted' || reason === 'daemon_shutdown' ? reason : 'stopped'
    await entry.background
    if (entry.runtime) {
      try {
        await entry.runtime.close(reason)
      } catch (error) {
        if (error instanceof ManagedRuntimeTerminatedError) {
          this.publishTerminal(entry, 'failed', 'runtime_failed')
          throw error.cause
        }
        throw error
      }
    }
    if (entry.stoppingTerminal === 'failed') {
      this.publishTerminal(entry, 'failed', 'runtime_failed')
    } else {
      this.publishTerminal(entry, 'ended', endedReason)
    }
    return { status: 'stopped' }
  }

  private publishTerminal(entry: SessionEntry, status: 'ended' | 'failed', reason: string): void {
    entry.runtime = null
    entry.state = 'terminal'
    entry.terminal = {
      lastStatus: status,
      endedAt: this.now(),
      endedReason: reason,
    }
    this.onStatusChanged(entry.sessionId, status)
  }

  private assertSameRelationship(entry: SessionEntry, request: EnsureSessionRequest): void {
    if (entry.taskId !== request.taskId || entry.agentId !== request.agentId)
      throw new RpcError('SessionUnavailable', `会话 ${request.sessionId} 的归属信息不匹配`)
  }
}
