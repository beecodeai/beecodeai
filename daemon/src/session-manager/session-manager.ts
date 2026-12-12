import { RpcError } from '../errors'
import type { SessionContextUsage, SessionRuntimeInfo } from '../runtime/interface'
import type { SessionMessageEvent } from '../session/message-event'
import type { LocalDataAction } from './session-local-data'
import type {
  CredentialUseResult,
  EnsureSessionOptions,
  EnsureSessionRequest,
  PublicSessionStatus,
  RepoUseParams,
  RepoUseResult,
  SessionEntry,
  SessionManagerOptions,
  SessionStatusCheckpoint,
  SessionUnread,
  StopSessionRequest,
} from './session-manager-contract'
import { messages, openMessageStream, type SessionMessagesDeps } from './session-messages'
import { SessionOperations } from './session-operations'
import { RecoveryTargetEndedError } from './session-prepare'
import {
  acknowledgeStatus,
  cleanupTask,
  contextUsage,
  credentialCleanup,
  credentialUse,
  eventsAvailable,
  gitStatus,
  listRuntimeSessionIds,
  listSessionIds,
  readUnread,
  relationship,
  repoUse,
  requestReset,
  runtimeInfo,
  type SessionQueriesDeps,
  status,
  workdir,
} from './session-queries'
import {
  failRuntime,
  observeRuntimeStatus,
  observeRuntimeTerminal,
  publishTerminal,
  restartAfterResourceKill,
  type SessionRecoveryDeps,
} from './session-recovery'
import type { SessionRecoveryClassification } from './session-resume'
import { closeLocal, interrupt, type SessionStopDeps, stop, stopDirect } from './session-stop'

export class SessionManager {
  private readonly entries = new Map<number, SessionEntry>()
  private readonly messageUsers = new Map<number, number>()
  /** 服务端已请求停止的会话；只用于拦截资源熔断后的自动重启，不拦正常 ensure。 */
  private readonly stoppedSessions = new Set<number>()
  /** 同一 session 的写操作串行化与结果时限。 */
  private readonly operations: SessionOperations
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
  private readonly reconcileLocalData?: SessionManagerOptions['reconcileLocalData']
  /** 单次操作的结果上限（毫秒）；回复提醒的追平也复用它作为放弃线。 */
  readonly operationDeadlineMs: number
  private readonly messageStoreBusyTimeoutMs: number
  /** 消息读取视图的依赖。 */
  private readonly messagesDeps: SessionMessagesDeps
  /** 状态与查询的依赖。 */
  private readonly queriesDeps: SessionQueriesDeps
  /** 运行时终态与熔断恢复的依赖。 */
  private readonly recoveryDeps: SessionRecoveryDeps
  /** 停止/中断的依赖。 */
  private readonly stopDeps: SessionStopDeps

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
    this.reconcileLocalData = options.reconcileLocalData
    this.operationDeadlineMs = options.operationDeadlineMs ?? 5_000
    this.operations = new SessionOperations(this.operationDeadlineMs)
    this.messageStoreBusyTimeoutMs = options.messageStoreBusyTimeoutMs ?? 250
    this.messagesDeps = {
      entries: this.entries,
      resolveMessageStorePath: options.resolveMessageStorePath,
      resolveLiveBuffer: options.resolveLiveBuffer,
      messageStoreBusyTimeoutMs: this.messageStoreBusyTimeoutMs,
      acquireMessageUser: (sessionId) => this.acquireMessageUser(sessionId),
    }
    this.queriesDeps = {
      entries: this.entries,
      stop: (request) => this.stop(request),
      now: () => this.now(),
      resolveCheckpoint: (sessionId) => this.resolveCheckpoint(sessionId),
      resolveWorkdir: this.resolveWorkdir,
      resolveGitStatus: this.resolveGitStatus,
      readUnreadImpl: this.readUnreadImpl,
      credentialUseImpl: this.credentialUseImpl,
      credentialCleanupImpl: this.credentialCleanupImpl,
      repoUseImpl: this.repoUseImpl,
      requestResetImpl: this.requestResetImpl,
      onEventsAvailable: (request) => this.onEventsAvailable(request),
      runInOperationLane: (sessionId, operation) =>
        this.operations.runInOperationLane(sessionId, operation),
      withOutcomeDeadline: (operation, label) =>
        this.operations.withOutcomeDeadline(operation, label),
    }
    this.stopDeps = {
      entries: this.entries,
      stoppedSessions: this.stoppedSessions,
      operations: this.operations,
      onSessionClosing: (sessionId) => this.onSessionClosing(sessionId),
      publishTerminal: (entry, status, reason) =>
        publishTerminal(this.recoveryDeps, entry, status, reason),
    }
    this.recoveryDeps = {
      entries: this.entries,
      stoppedSessions: this.stoppedSessions,
      now: () => this.now(),
      onStatusChanged: (sessionId, status) => this.onStatusChanged(sessionId, status),
      onSessionClosing: (sessionId) => this.onSessionClosing(sessionId),
      ensure: (request, options) => this.ensure(request, options),
      stopDirect: (request) => this.stopDirect(request),
    }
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
    const classification: SessionRecoveryClassification = options.force
      ? { hasWork: true, action: { kind: 'none' } }
      : this.classifyRecovery
        ? await this.classifyRecovery(request).catch((error) => {
            console.error(
              `[session-manager] recovery classification failed for ${request.sessionId}:`,
              error,
            )
            return { hasWork: true, action: { kind: 'none' } } as const
          })
        : { hasWork: true, action: { kind: 'none' } }
    if (!classification.hasWork) {
      // 不启动也要修数据：游标超前需要下调，否则之后的新事件会被过滤掉（静默停住）。
      if (classification.action.kind !== 'none')
        this.applyLocalDataAction(request, classification.action)
      return { status: 'accepted', lastStatus: 'idle', disposition: 'noop' }
    }

    // 普通 ensure 是新的运行意图，清掉历史 stop 标记；recovery ensure 保留标记，
    // 由 restartAfterResourceKill 在 ensure 之后再次检查，避免「检查后、ensure 前」漏 stop。
    if (!request.recovery) this.stoppedSessions.delete(request.sessionId)

    const abort = new AbortController()
    const entry: SessionEntry = {
      ...request,
      ...(classification.action.kind === 'none' ? {} : { localDataAction: classification.action }),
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

  async interrupt(sessionId: number): Promise<{ interrupted: true }> {
    return interrupt(this.stopDeps, sessionId)
  }

  closeLocal(
    sessionId: number,
    reason: 'close' | 'abandon',
  ): Promise<{ status: 'stopped' | 'already_stopped' }> {
    return closeLocal(this.stopDeps, sessionId, reason)
  }

  contextUsage(sessionId: number): Promise<SessionContextUsage> {
    return contextUsage(this.queriesDeps, sessionId)
  }

  runtimeInfo(sessionId: number): Promise<SessionRuntimeInfo> {
    return runtimeInfo(this.queriesDeps, sessionId)
  }

  workdir(sessionId: number): Promise<string> {
    return workdir(this.queriesDeps, sessionId)
  }

  gitStatus(sessionId: number): Promise<unknown> {
    return gitStatus(this.queriesDeps, sessionId)
  }

  async cleanupTask(taskId: number): Promise<{ status: 'cleaned' | 'already-cleaned' }> {
    return cleanupTask(this.queriesDeps, taskId)
  }

  async messages(params: {
    sessionId: number
    afterSeq?: number
    beforeSeq?: number
    limit: number
  }): Promise<{ events: unknown[]; nextCursor: number; hasMore: boolean }> {
    return messages(this.messagesDeps, params)
  }

  async openMessageStream(params: { sessionId: number; afterSeq: number }): Promise<{
    events: AsyncIterable<SessionMessageEvent>
    close(): void
  }> {
    return openMessageStream(this.messagesDeps, params)
  }

  relationship(sessionId: number): EnsureSessionRequest {
    return relationship(this.queriesDeps, sessionId)
  }

  eventsAvailable(sessionId: number): { status: 'accepted' } {
    return eventsAvailable(this.queriesDeps, sessionId)
  }

  async readUnread(sessionId: number): Promise<SessionUnread> {
    return readUnread(this.queriesDeps, sessionId)
  }

  async credentialCleanup(taskId: number, credentialId: number): Promise<number> {
    return credentialCleanup(this.queriesDeps, taskId, credentialId)
  }

  async credentialUse(sessionId: number, credentialId: number): Promise<CredentialUseResult> {
    return credentialUse(this.queriesDeps, sessionId, credentialId)
  }

  async repoUse(sessionId: number, params: RepoUseParams): Promise<RepoUseResult> {
    return repoUse(this.queriesDeps, sessionId, params)
  }

  requestReset(sessionId: number): void {
    requestReset(this.queriesDeps, sessionId)
  }

  stop(request: StopSessionRequest): Promise<{ status: 'stopped' | 'already_stopped' }> {
    return stop(this.stopDeps, request)
  }

  private stopDirect(
    request: StopSessionRequest,
  ): Promise<{ status: 'stopped' | 'already_stopped' }> {
    return stopDirect(this.stopDeps, request)
  }

  observeRuntimeStatus(
    sessionId: number,
    status: 'idle' | 'turn_running' | 'turn_error' | 'background_running',
  ): void {
    observeRuntimeStatus(this.recoveryDeps, sessionId, status)
  }

  observeRuntimeTerminal(sessionId: number, reason: string, failed = false): void {
    observeRuntimeTerminal(this.recoveryDeps, sessionId, reason, failed)
  }

  async failRuntime(sessionId: number): Promise<void> {
    return failRuntime(this.recoveryDeps, sessionId)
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
    return status(this.queriesDeps, sessionIds)
  }

  beginDrain(): void {
    this.accepting = false
  }

  listSessionIds(): number[] {
    return listSessionIds(this.queriesDeps)
  }

  listRuntimeSessionIds(): number[] {
    return listRuntimeSessionIds(this.queriesDeps)
  }

  acknowledgeStatus(sessionId: number, observedStatus: PublicSessionStatus): void {
    acknowledgeStatus(this.queriesDeps, sessionId, observedStatus)
  }

  /**
   * 资源熔断/停滞关闭完成后，由 Daemon 本地决定是否自动重启。
   *
   * candidate 的 task/agent 来自关闭前捕获的 registry entry，不依赖 terminal entry
   * 是否还在（preparing 不会被 ack，但保留防御）。判定只读本机 Message Store；
   * 不恢复或 ensure 失败收敛 failed；已请求停止收敛 ended。
   */
  async restartAfterResourceKill(candidate: EnsureSessionRequest): Promise<void> {
    return restartAfterResourceKill(this.recoveryDeps, candidate)
  }

  waitForBackground(sessionId: number): Promise<void> {
    return this.entries.get(sessionId)?.background ?? Promise.resolve()
  }

  private applyLocalDataAction(request: EnsureSessionRequest, action: LocalDataAction): void {
    if (!this.reconcileLocalData)
      throw new RpcError('SessionUnavailable', `会话 ${request.sessionId} 的本机数据无法校正`)
    const checkpoint = this.resolveCheckpoint(request.sessionId)
    const staleTaskId = action.kind === 'reset' ? action.staleTaskId : undefined
    this.reconcileLocalData({
      sessionId: request.sessionId,
      taskId: staleTaskId ?? request.taskId,
      action,
      staleLabel: checkpoint?.sessionCreatedAt ?? null,
    })
  }

  private async runPrepare(entry: SessionEntry, signal: AbortSignal): Promise<void> {
    try {
      // 本机数据先对账（改名让位 / 删断点 / 下调游标），失败走 prepare 失败路径：会话 failed + 日志，
      // 数据保持原样，下次重试还能重新识别。
      if (entry.localDataAction && entry.localDataAction.kind !== 'none') {
        this.applyLocalDataAction(entry, entry.localDataAction)
        entry.localDataAction = undefined
      }
      const runtime = await this.prepare(
        {
          sessionId: entry.sessionId,
          taskId: entry.taskId,
          agentId: entry.agentId,
          ...(entry.createdAt === undefined ? {} : { createdAt: entry.createdAt }),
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

  private assertSameRelationship(entry: SessionEntry, request: EnsureSessionRequest): void {
    if (entry.taskId !== request.taskId || entry.agentId !== request.agentId)
      throw new RpcError('SessionUnavailable', `会话 ${request.sessionId} 的归属信息不匹配`)
    // 身份：两边都知道且不同才是冲突；任一侧缺值（内部恢复 / 旧 Server / 老行）不比较。
    if (
      entry.createdAt !== undefined &&
      request.createdAt !== undefined &&
      entry.createdAt !== request.createdAt
    )
      throw new RpcError('SessionUnavailable', `会话 ${request.sessionId} 的身份信息不匹配`)
  }
}
