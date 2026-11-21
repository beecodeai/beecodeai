/**
 * SessionRegistry — session-scoped 注册中心
 *
 * 一个 sessionId ↔ 一个 RuntimeSessionHandle + 一个 TurnQueue<TaskEvent> + 一个 SessionStreamBuffer。
 * 类型定义见 types.ts，sink/工厂见 sink-factory.ts，idle 定时器见 idle-timer.ts。
 */

import { getIdleTimeoutMs } from '../env-config'
import { RpcError } from '../errors'
import type { ScopeCleanupOutcome } from '../resources/interface'
import type { RuntimeSessionCloseContext } from '../runtime/interface'
import type { PromptDriverHandle } from '../services/runtime-session-factory'
import { sessionStorePath } from '../services/task-paths'
import { SessionStreamBufferManager } from './buffer'
import { SESSION_TERMINATED } from './control-facts'
import { IdleTimerManager } from './idle-timer'
import { ControlFactSchema } from './message-projector'
import { serializeRawForStore } from './message-store/schema'
import { SessionMessageReader, SessionMessageWriter } from './message-store/sqlite-store'
import { normalizedSessionMessageToSequencedEvent } from './normalized-message-event'
import { terminalNotice } from './restart-continuation'
import { attachMessageProjection, createBufferSink, createLongLivedSession } from './sink-factory'
import { type QueuedTaskEvent, TurnQueue } from './turn-queue'
import {
  hasActiveWork,
  type OpenSessionArgs,
  type OpenWorkerSessionArgs,
  type ProjectedSessionLifecycleEvent,
  type SessionCloseCause,
  type SessionCloseInfo,
  type SessionEntry,
  type SessionEntryStatus,
  type SessionRegistryOptions,
} from './types'

export type { SessionRegistryOptions } from './types'

const SESSION_STATUS_LABELS: Record<SessionEntryStatus, string> = {
  preparing: '准备中',
  opening: '启动中',
  idle: '空闲',
  turn_running: '轮次执行中',
  turn_error: '轮次出错',
  background_running: '后台任务运行中',
  closing: '关闭中',
}

function sessionStatusLabel(status: SessionEntryStatus): string {
  return SESSION_STATUS_LABELS[status]
}

/**
 * 一条输入的消费等待结果：
 * - `consumed`：runtime 在受理/取队点产出了 `InputConsumed`，可以提交 durable 水位；
 * - `unavailable`：会话在回执前已不可用（close/dead）——不得据此提交，恢复后重投。
 *
 * 没有时间上界：回执只在确定性事实处 settle（受理回执 / 会话不可用）。
 */
export type InputConsumptionOutcome = 'consumed' | 'unavailable'

type InputConsumptionWaiter = (outcome: InputConsumptionOutcome) => void

export class SessionRegistry {
  private readonly entries = new Map<number, SessionEntry>()
  private readonly promptDrivers = new Map<number, PromptDriverHandle>()
  private readonly buffers: SessionStreamBufferManager
  private readonly idleTimers: IdleTimerManager
  private readonly now: () => number
  private readonly onSessionDead?: (
    sessionId: number,
    error: { code: string; message: string },
  ) => void
  private readonly onTurnError?: (
    sessionId: number,
    error: { code: string; message: string },
  ) => void
  private readonly onSessionClosed?: (sessionId: number, info: SessionCloseInfo) => void
  private readonly onStatusChange?: (sessionId: number, newStatus: SessionEntryStatus) => void
  private readonly statusListeners = new Set<
    (sessionId: number, status: SessionEntryStatus) => void
  >()
  /** 仅在终态事实无法落库时触发的回退通道（正常路径不触发；见 failWorkerSessionWithCode）。 */
  private readonly terminalFallbackListeners = new Set<
    (sessionId: number, error: { code: string; message: string }) => void
  >()
  private readonly turnErrorListeners = new Set<
    (sessionId: number, error: { code: string; message: string }) => void
  >()
  private readonly projectedLifecycleListeners = new Set<
    (event: ProjectedSessionLifecycleEvent) => void
  >()
  /**
   * 会话内已消费的输入 id 集合，以及等待某条输入回执的 waiter。
   * 由 `InputConsumed` 事实（sink/projector）驱动；worker 与进程内两条路径共用。
   */
  private readonly inputConsumedIds = new Map<number, Set<string>>()
  private readonly inputConsumedWaiters = new Map<
    number,
    Map<string, Set<InputConsumptionWaiter>>
  >()
  private readonly turnSettledCounts = new Map<number, number>()
  /** 当前 turn 的起始水位：本轮首条输入对应的事件 id；turn 中途注入的事件都大于它。 */
  private readonly turnBaselines = new Map<number, number>()
  /** 由 SessionComposition 注册；未注册时 reply-reminder 为 no-op。 */
  private replyReminderCandidateHandler?: (sessionId: number) => void
  /** 由 SessionComposition 注册；未注册时收口检查为 no-op。 */
  private briefingDueCandidateHandler?: (sessionId: number) => void
  private contextResetCandidateHandler?: (
    sessionId: number,
    outcome: 'completed' | 'turn-error',
  ) => void
  private readonly turnSettledWaiters = new Map<
    number,
    Set<{ observed: number; resolve: () => void }>
  >()

  constructor(opts: SessionRegistryOptions = {}) {
    this.buffers = new SessionStreamBufferManager()
    this.idleTimers = new IdleTimerManager(opts.idleTimeoutMs ?? getIdleTimeoutMs())
    this.now = opts.now ?? Date.now
    this.onSessionDead = opts.onSessionDead
    this.onTurnError = opts.onTurnError
    this.onSessionClosed = opts.onSessionClosed
    this.onStatusChange = opts.onStatusChange
  }

  get activeCount(): number {
    return this.entries.size
  }

  listActiveIds(): number[] {
    return [...this.entries.keys()]
  }

  get(sessionId: number): SessionEntry | undefined {
    return this.entries.get(sessionId)
  }

  getStreamBuffer(sessionId: number) {
    return this.buffers.get(sessionId)
  }

  subscribeStatus(listener: (sessionId: number, status: SessionEntryStatus) => void): () => void {
    this.statusListeners.add(listener)
    return () => this.statusListeners.delete(listener)
  }

  /** 会话内已发生的 `TurnEnded` 事实数（单调，按 sessionId）。 */
  turnSettledCount(sessionId: number): number {
    return this.turnSettledCounts.get(sessionId) ?? 0
  }

  /**
   * 本 active run 已成功压缩次数。物化时从 message store 重建（部分索引，O(1)），
   * 之后每投影到一条 context_compaction 标记 +1（sink 的 broadcast 单点）。
   * driver 在 turn 启动前据此判断是否请求上下文重置。
   */
  compactionCount(sessionId: number): number {
    return this.entries.get(sessionId)?.compactionCount ?? 0
  }

  /** 登记「本轮结束后重置」；只写内存标记，不结束会话、不停 runtime。 */
  requestReset(sessionId: number): void {
    const entry = this.entries.get(sessionId)
    if (entry) entry.resetRequested = true
  }

  /** 本会话是否已登记重置（turn 边界据此决定执行）。 */
  isResetRequested(sessionId: number): boolean {
    return this.entries.get(sessionId)?.resetRequested === true
  }

  /** 重置已执行或不再需要时清除标记。 */
  clearResetRequested(sessionId: number): void {
    const entry = this.entries.get(sessionId)
    if (entry) entry.resetRequested = false
  }

  /** 记录 driver 已取走一批输入；让在途的回复提醒判定作废。已移除的 entry no-op。 */
  recordBatchDrained(sessionId: number): void {
    const entry = this.entries.get(sessionId)
    if (entry) entry.batchesDrained += 1
  }

  /** 注册 turn 终态后的回复提醒候选处理；由 SessionComposition 在启动时设置。 */
  setReplyReminderCandidateHandler(handler: (sessionId: number) => void): void {
    this.replyReminderCandidateHandler = handler
  }

  /** 注册 turn 终态 / 最后一个后台子代理结束后的收口检查；由 SessionComposition 设置。 */
  setBriefingDueCandidateHandler(handler: (sessionId: number) => void): void {
    this.briefingDueCandidateHandler = handler
  }

  /** 注册 turn 终态后的上下文重置 / 用量提醒候选处理；由 SessionComposition 设置。 */
  setContextResetCandidateHandler(
    handler: (sessionId: number, outcome: 'completed' | 'turn-error') => void,
  ): void {
    this.contextResetCandidateHandler = handler
  }

  /** 记录当前 turn 的起始水位（本轮首条输入的事件 id）。由 prompt driver 在新 turn 首条输入时调用。 */
  recordTurnBaseline(sessionId: number, eventId: number): void {
    this.turnBaselines.set(sessionId, eventId)
  }

  /** 当前 turn 起始水位；尚未开始 turn 时返回 undefined。 */
  turnBaseline(sessionId: number): number | undefined {
    return this.turnBaselines.get(sessionId)
  }

  /**
   * 等待某条输入（`inputId`）的消费回执。
   *
   * 只在确定性事实处 settle：`consumed`（runtime 产 `InputConsumed`）或
   * `unavailable`（会话在回执前 close/dead，调用方**不得**据此提交水位，恢复后重投）。
   * 不设时间上界——超时无法判断 runtime 是否健康，且会误杀合法的长 turn。
   */
  waitForInputConsumed(sessionId: number, inputId: string): Promise<InputConsumptionOutcome> {
    if (this.inputConsumedIds.get(sessionId)?.has(inputId)) return Promise.resolve('consumed')
    if (!this.entries.has(sessionId)) return Promise.resolve('unavailable')
    return new Promise<InputConsumptionOutcome>((resolve) => {
      let settled = false
      const byInput = this.inputConsumedWaiters.get(sessionId) ?? new Map()
      const waiters = byInput.get(inputId) ?? new Set<InputConsumptionWaiter>()
      const settle = (outcome: InputConsumptionOutcome) => {
        if (settled) return
        settled = true
        waiters.delete(settle)
        if (waiters.size === 0) byInput.delete(inputId)
        if (byInput.size === 0) this.inputConsumedWaiters.delete(sessionId)
        resolve(outcome)
      }
      waiters.add(settle)
      byInput.set(inputId, waiters)
      this.inputConsumedWaiters.set(sessionId, byInput)
    })
  }

  /** 释放一个不再需要的 input 回执 waiter（例如 prompt 被 dropped/failed）。 */
  abandonInputConsumed(sessionId: number, inputId: string): void {
    const waiters = this.inputConsumedWaiters.get(sessionId)?.get(inputId)
    if (!waiters) return
    for (const settle of [...waiters]) settle('unavailable')
  }

  /** 等待该 session 的下一轮 turn 终态（相对 `observed` 计数）；会话不可用时立即返回。 */
  waitForTurnSettled(sessionId: number, observed: number): Promise<void> {
    if (this.turnSettledCount(sessionId) > observed) return Promise.resolve()
    if (!this.entries.has(sessionId)) return Promise.resolve()
    return new Promise<void>((resolve) => {
      const waiters = this.turnSettledWaiters.get(sessionId) ?? new Set()
      waiters.add({ observed, resolve })
      this.turnSettledWaiters.set(sessionId, waiters)
    })
  }

  private recordInputConsumed(sessionId: number, inputId: string): void {
    const consumed = this.inputConsumedIds.get(sessionId) ?? new Set<string>()
    consumed.add(inputId)
    this.inputConsumedIds.set(sessionId, consumed)
    const waiters = this.inputConsumedWaiters.get(sessionId)?.get(inputId)
    if (!waiters) return
    for (const settle of [...waiters]) settle('consumed')
  }

  private recordTurnSettled(sessionId: number): void {
    this.turnSettledCounts.set(sessionId, this.turnSettledCount(sessionId) + 1)
    const waiters = this.turnSettledWaiters.get(sessionId)
    if (!waiters) return
    this.turnSettledWaiters.delete(sessionId)
    for (const waiter of waiters) waiter.resolve()
  }

  /** 会话不可用时释放全部等待者；input 回执用 `unavailable` 明确「未被消费」。 */
  private releaseTurnWaiters(sessionId: number): void {
    const consumed = this.inputConsumedWaiters.get(sessionId)
    if (consumed) {
      for (const waiters of consumed.values()) {
        for (const settle of [...waiters]) settle('unavailable')
      }
      this.inputConsumedWaiters.delete(sessionId)
    }
    const settled = this.turnSettledWaiters.get(sessionId)
    if (settled) {
      this.turnSettledWaiters.delete(sessionId)
      for (const waiter of settled) waiter.resolve()
    }
  }

  /**
   * 订阅「worker 死亡且终态事实未能提交」的回退通知。
   *
   * 终态状态只由已提交的 SessionTerminated 事实驱动；只有当事实写入失败时才用这条回退
   * 通道把会话收口为 failed，避免静默停留在旧状态。
   */
  subscribeTerminalFallback(
    listener: (sessionId: number, error: { code: string; message: string }) => void,
  ): () => void {
    this.terminalFallbackListeners.add(listener)
    return () => this.terminalFallbackListeners.delete(listener)
  }

  subscribeTurnError(
    listener: (sessionId: number, error: { code: string; message: string }) => void,
  ): () => void {
    this.turnErrorListeners.add(listener)
    return () => this.turnErrorListeners.delete(listener)
  }

  private publishStatus(sessionId: number, status: SessionEntryStatus): void {
    // 会话进入 closing 后不会再有新的 turn 边界事实：释放 driver 的 turn 等待，避免悬挂。
    if (status === 'closing') this.releaseTurnWaiters(sessionId)
    this.onStatusChange?.(sessionId, status)
    for (const listener of this.statusListeners) listener(sessionId, status)
  }

  private publishClosed(sessionId: number, info: SessionCloseInfo): void {
    this.onSessionClosed?.(sessionId, info)
  }

  private publishDead(sessionId: number, error: { code: string; message: string }): void {
    this.releaseTurnWaiters(sessionId)
    this.onSessionDead?.(sessionId, error)
  }

  private publishTerminalFallback(
    sessionId: number,
    error: { code: string; message: string },
  ): void {
    for (const listener of this.terminalFallbackListeners) listener(sessionId, error)
  }

  private publishTurnError(sessionId: number, error: { code: string; message: string }): void {
    this.onTurnError?.(sessionId, error)
    for (const listener of this.turnErrorListeners) listener(sessionId, error)
  }

  subscribeProjectedLifecycle(
    listener: (event: ProjectedSessionLifecycleEvent) => void,
  ): () => void {
    this.projectedLifecycleListeners.add(listener)
    return () => this.projectedLifecycleListeners.delete(listener)
  }

  /**
   * 中断已受理：worker/adapter 可能不再补 job/settled 或子代理结束事件，
   * 直接收口后台活动，避免会话永久停在 background_running。
   */
  settleBackgroundAfterInterrupt(sessionId: number): void {
    const entry = this.entries.get(sessionId)
    if (!entry) return
    if (!entry.jobActive && !entry.subagentActive) return
    entry.jobActive = false
    entry.subagentActive = false
    if (entry.status === 'background_running') {
      entry.status = 'idle'
      this.publishStatus(sessionId, 'idle')
    }
    this.scheduleIdleCheck(sessionId)
  }

  /**
   * 列出有活动工作（回合或后台子代理）的 entry，供 StallDetector 遍历。
   *
   * 按活动标志取，不按展示状态取：turn_error 时仍可能有子代理在跑；
   * 正在关闭的 session 排除，避免对已进入关闭流程的会话动手。
   */
  listTurnRunningEntries(): SessionEntry[] {
    const result: SessionEntry[] = []
    for (const entry of this.entries.values()) {
      if (entry.status === 'closing') continue
      if (entry.turnActive || entry.subagentActive) result.push(entry)
    }
    return result
  }

  /**
   * 注册占位 entry（只创建 buffer，不创建 TurnQueue 和 RuntimeSessionHandle）。
   *
   * 身份必须在占位时就写入：worker 启动期间 scope 已存在，资源快照会读到这条 entry；
   * 若此时 task/agent 仍是 0，daemon/runtime/resource 的出站 schema 校验会失败。
   */
  registerPlaceholder(
    sessionId: number,
    identity: { taskId: number; agentId: number; runtimeType: string },
  ): SessionEntry {
    if (this.entries.has(sessionId)) {
      throw new RpcError('InvalidParams', `会话 ${sessionId} 已存在`)
    }
    const buffer = this.buffers.create(sessionId)
    const entry: SessionEntry = {
      sessionId,
      agentId: identity.agentId,
      taskId: identity.taskId,
      runtimeType: identity.runtimeType,
      session: null as never,
      turnQueue: null as never,
      buffer,
      status: 'preparing',
      turnActive: false,
      subagentActive: false,
      jobActive: false,
      lastActiveAt: this.now(),
      lastRuntimeOutputAt: 0,
      runtimeOutputCount: 0,
      batchesDrained: 0,
    }
    this.entries.set(sessionId, entry)
    this.scheduleIdleCheck(sessionId)
    return entry
  }

  /**
   * 在 preparing/opening entry 上创建并挂载空 turnQueue（唯一入口）。
   * Task Event 只能由 per-Session catch-up coordinator 完成页校验与附件整批物化后 admission。
   *
   * 防御（结构上保证 turnQueue 只创建一次、只挂载一次）：
   *  - entry 不存在 → SessionNotFound
   *  - turnQueue 已挂载 → InvalidParams（防重复挂载）
   */
  attachTurnQueue(sessionId: number): TurnQueue<QueuedTaskEvent> {
    const entry = this.entries.get(sessionId)
    if (!entry) {
      throw new RpcError('SessionNotFound', `会话 ${sessionId} 不存在`)
    }
    if (entry.turnQueue) {
      throw new RpcError('InvalidParams', `会话 ${sessionId} 的输入队列已挂载`)
    }
    const turnQueue = new TurnQueue<QueuedTaskEvent>()
    entry.turnQueue = turnQueue
    return turnQueue
  }

  /** Remove an opening placeholder after runtime creation failed before an active handle existed. */
  discardOpeningSession(sessionId: number): void {
    const entry = this.entries.get(sessionId)
    if (!entry) return
    if (entry.status !== 'preparing' && entry.status !== 'opening') {
      throw new RpcError('InvalidParams', `会话 ${sessionId} 已处于活动状态`)
    }
    this.idleTimers.cancel(sessionId)
    this.cancelPromptDriver(sessionId)
    entry.turnQueue?.close()
    this.releaseMessageResources(entry)
    entry.buffer.markCompleted()
    this.entries.delete(sessionId)
    this.buffers.remove(sessionId)
  }

  /** Remove a managed Worker entry whose setup failed after Registry publication. */
  discardWorkerSetupSession(sessionId: number): void {
    const entry = this.entries.get(sessionId)
    if (!entry) return
    if (!this.isManagedWorker(entry)) {
      throw new RpcError('InvalidParams', `会话 ${sessionId} 不是受管的 Worker 会话`)
    }
    this.idleTimers.cancel(sessionId)
    this.cancelPromptDriver(sessionId)
    entry.turnQueue?.close()
    this.releaseMessageResources(entry)
    entry.buffer.markCompleted()
    this.entries.delete(sessionId)
    this.buffers.remove(sessionId)
  }

  /** 创建并启动一个新 session（复用占位 entry 或新建）。 */
  openSession(args: OpenSessionArgs): SessionEntry {
    const existing = this.entries.get(args.sessionId)
    // 如果有占位 entry（status 为 preparing / opening / turn_running），复用它。
    // turnQueue 必须已由 attachTurnQueue 挂载 —— startSession 会断言，未挂载则抛错。
    // turn_running 状态：SDK 在 runtime.createSession 期间已开始消费 prompt（reopen 场景竞态）。
    if (
      existing &&
      (existing.status === 'preparing' ||
        existing.status === 'opening' ||
        existing.status === 'turn_running')
    ) {
      existing.agentId = args.agentId
      existing.taskId = args.taskId
      existing.runtimeType = args.runtimeType ?? ''
      return this.startSession(existing, args)
    } else if (existing) {
      if (existing.status === 'closing') {
        throw new RpcError('InvalidParams', `会话 ${args.sessionId} 正在关闭`)
      }
      throw new RpcError('InvalidParams', `会话 ${args.sessionId} 已存在`)
    }

    // 新建路径：先创建 preparing entry，再用 attachTurnQueue（统一入口）挂载 turnQueue，
    // 最后 startSession。不直接 new TurnQueue —— 保证 turnQueue 创建/挂载只有一个入口。
    const buffer = this.buffers.create(args.sessionId)
    const entry: SessionEntry = {
      sessionId: args.sessionId,
      agentId: args.agentId,
      taskId: args.taskId,
      runtimeType: args.runtimeType ?? '',
      session: null as never,
      turnQueue: null as never,
      buffer,
      status: 'preparing',
      turnActive: false,
      subagentActive: false,
      jobActive: false,
      lastActiveAt: this.now(),
      lastRuntimeOutputAt: 0,
      runtimeOutputCount: 0,
      batchesDrained: 0,
    }
    this.entries.set(args.sessionId, entry)
    this.attachTurnQueue(args.sessionId)
    return this.startSession(entry, args)
  }

  /** Open a session whose sole message writer lives in the managed Worker process. */
  openWorkerSession(args: OpenWorkerSessionArgs): SessionEntry {
    const entry = this.entries.get(args.sessionId)
    if (!entry) {
      throw new RpcError('SessionNotFound', `会话 ${args.sessionId} 不存在`)
    }
    if (entry.status !== 'preparing' && entry.status !== 'opening') {
      throw new RpcError('InvalidParams', `会话 ${args.sessionId} 已处于活动状态`)
    }
    if (!entry.turnQueue) {
      throw new RpcError('InvalidParams', `会话 ${entry.sessionId} 的输入队列未挂载`)
    }
    if (entry.messageWriter || entry.messageReader || entry.projector) {
      throw new RpcError('InvalidParams', `会话 ${entry.sessionId} 的消息资源已打开`)
    }

    entry.agentId = args.agentId
    entry.taskId = args.taskId
    entry.runtimeType = args.runtimeType
    entry.managedWorker = true
    entry.workerInstanceId = args.workerInstanceId
    entry.session = args.runtimeSession
    entry.messageStorePath = args.messageStorePath
    try {
      entry.messageReader = new SessionMessageReader(entry.sessionId, args.messageStorePath)
      entry.compactionCount = entry.messageReader.countCompactions()
      attachMessageProjection(entry, this.makeSinkCleanup())
    } catch (error) {
      try {
        entry.messageReader?.close()
      } finally {
        entry.messageReader = undefined
        entry.messageStorePath = undefined
      }
      throw error
    }
    entry.status = 'idle'
    this.scheduleIdleCheck(entry.sessionId)
    this.publishStatus(entry.sessionId, entry.status)
    return entry
  }

  /** Project a committed Worker watermark through the daemon's readonly reader. */
  projectWorkerMessages(sessionId: number, committedThrough: number): void {
    const entry = this.requireEntry(sessionId)
    if (!this.isManagedWorker(entry) || !entry.projector || entry.messageWriter) {
      throw new RpcError('InvalidParams', `会话 ${sessionId} 不是受管的 Worker 会话`)
    }
    try {
      entry.projector.projectThrough(committedThrough)
    } catch (error) {
      this.failMessageStream(entry, error)
      console.error(`[session-registry] message projection failed for ${sessionId}:`, error)
      throw new RpcError(
        'MessageProjectionFailed',
        `会话 ${sessionId} 的消息投影失败：${error instanceof Error ? error.message : String(error)}`,
        { sessionId, committedThrough },
      )
    }
  }

  /** Reconcile every durable row before exposing an unexpected managed Worker death. */
  failWorkerSession(sessionId: number, error: unknown, workerInstanceId: string): void {
    this.failWorkerSessionWithCode(sessionId, error, 'RUNTIME_WORKER_EXITED', workerInstanceId)
  }

  /**
   * Runtime 只关一次：失败收口先到就由它带着根因发起，正常关闭到就复用同一个 promise。
   * 两个入口都直接调 entry.session.close，所以不依赖 entry 是否还在 entries 表里。
   */
  private closeRuntimeOnce(
    entry: SessionEntry,
    context: RuntimeSessionCloseContext,
  ): Promise<unknown> {
    if (entry.runtimeClose === undefined) {
      const attempt = Promise.resolve(entry.session.close(context))
      entry.runtimeClose = attempt
      // 关闭失败要允许重试（registry.close 对失败的 closePromise 也是这么处理的），
      // 只有成功的那一次才锁住，避免并发/后到的调用重复发 close。
      void attempt.catch(() => {
        if (entry.runtimeClose === attempt) entry.runtimeClose = undefined
      })
    }
    return entry.runtimeClose
  }

  private failWorkerSessionWithCode(
    sessionId: number,
    error: unknown,
    code: string,
    workerInstanceId?: string,
    /** 兜底终态优先写根因（例如受理超时），关闭阶段的报错留在日志里当诊断。 */
    messageOverride?: string,
  ): void {
    const entry = this.entries.get(sessionId)
    if (!entry) return
    let message = messageOverride ?? (error instanceof Error ? error.message : String(error))
    let terminalCommitted = false
    if (this.isManagedWorker(entry) && !entry.messageWriter) {
      const reconciled = this.reconcileWorkerTail(entry, message, code, workerInstanceId)
      message = reconciled.message
      terminalCommitted = reconciled.terminalCommitted
    }
    if (
      !terminalCommitted &&
      this.entries.has(sessionId) &&
      this.isManagedWorker(entry) &&
      !entry.messageWriter
    ) {
      const persisted = this.persistWorkerDeadTerminal(entry, code, message, workerInstanceId)
      message = persisted.message
      terminalCommitted = persisted.committed
    }
    const releasedMessage = this.releaseFailedWorkerSession(
      sessionId,
      message,
      workerInstanceId,
      true,
    )
    if (releasedMessage !== undefined) message = releasedMessage
    if (message !== undefined) {
      this.publishDead(sessionId, { code, message })
      // 事实已提交时由投影驱动终态；事实缺失（store 不可写）时走回退通道，fail closed。
      if (!terminalCommitted) this.publishTerminalFallback(sessionId, { code, message })
    }
  }

  private reconcileWorkerTail(
    entry: SessionEntry,
    message: string,
    code: string,
    workerInstanceId?: string,
  ): { message: string; terminalCommitted: boolean } {
    if (!entry.projector) return { message, terminalCommitted: false }
    const terminalCommitted =
      entry.messageReader?.listAfterUnbounded(entry.projector.observedThrough).some((row) => {
        if (row.kind !== 'raw' || row.contentType !== 'control_fact') return false
        const fact = ControlFactSchema.safeParse(row.content)
        if (!fact.success) return false
        if (fact.data.type !== SESSION_TERMINATED) return false
        return (
          fact.data.reason === 'dead' &&
          fact.data.code === code &&
          (workerInstanceId === undefined || fact.data.workerInstanceId === workerInstanceId)
        )
      }) ?? false
    try {
      entry.projector.projectRemaining()
    } catch (projectionError) {
      if (workerInstanceId) {
        console.error('[session-registry] final Worker message projection failed', {
          sessionId: entry.sessionId,
          workerInstanceId,
          operation: 'projectRemaining',
          observedThrough: entry.projector.observedThrough,
          committedThrough: null,
          messageStorePath: entry.messageStorePath,
          error: errorDetails(projectionError),
        })
      }
      return {
        message: `${message}; final message reconciliation failed: ${
          projectionError instanceof Error ? projectionError.message : String(projectionError)
        }`,
        terminalCommitted,
      }
    }
    return { message, terminalCommitted }
  }

  private persistWorkerDeadTerminal(
    entry: SessionEntry,
    code: string,
    message: string,
    workerInstanceId?: string,
  ): { message: string; committed: boolean } {
    const storePath = entry.messageStorePath
    if (!storePath || !entry.projector) return { message, committed: false }
    const timestamp = Date.now()
    const notice = entry.closingNotice
    const closeCause = entry.closingCause
    let writer: SessionMessageWriter | undefined
    let committed = false
    try {
      writer = new SessionMessageWriter(entry.sessionId, storePath)
      const result = writer.append(
        {
          runtimeType: entry.runtimeType,
          kind: 'raw',
          contentType: 'control_fact',
          refSeq: null,
          content: JSON.stringify({
            type: SESSION_TERMINATED,
            reason: 'dead',
            code,
            message,
            ...(notice ? { notice } : {}),
            ...(closeCause ? { closeCause } : {}),
            ...(workerInstanceId ? { workerInstanceId } : {}),
          }),
          createdAt: timestamp,
        },
        [
          {
            runtimeType: entry.runtimeType,
            kind: 'normalized',
            contentType: SESSION_TERMINATED,
            refSeq: null,
            content: JSON.stringify({
              reason: 'dead',
              code,
              message,
              ...(closeCause ? { closeCause } : {}),
              ...(notice ? { notice } : {}),
            }),
            createdAt: timestamp,
          },
        ],
      )
      entry.projector.projectThrough(result.committedThrough)
      committed = true
    } catch (error) {
      if (!(error instanceof Error && error.message.startsWith('message writer lease is held:'))) {
        message = `${message}; dead terminal persistence failed: ${
          error instanceof Error ? error.message : String(error)
        }`
      }
    } finally {
      try {
        writer?.close()
      } catch (error) {
        message = `${message}; dead terminal writer close failed: ${
          error instanceof Error ? error.message : String(error)
        }`
      }
    }
    return { message, committed }
  }

  private releaseFailedWorkerSession(
    sessionId: number,
    error: unknown,
    workerInstanceId?: string,
    tailReconciled = false,
  ): string | undefined {
    const entry = this.entries.get(sessionId)
    if (!entry) return undefined
    if (!this.isManagedWorker(entry) || !entry.projector || entry.messageWriter) {
      throw new RpcError('InvalidParams', `会话 ${sessionId} 不是受管的 Worker 会话`)
    }

    let message = error instanceof Error ? error.message : String(error)
    if (!tailReconciled)
      message = this.reconcileWorkerTail(
        entry,
        message,
        'RUNTIME_WORKER_EXITED',
        workerInstanceId,
      ).message
    if (!this.entries.has(sessionId)) return message

    entry.buffer.markCompleted()
    this.idleTimers.cancel(sessionId)
    this.cancelPromptDriver(sessionId)
    entry.turnQueue?.close()
    try {
      this.releaseMessageResources(entry)
    } catch (closeError) {
      message = `${message}; message resource cleanup failed: ${
        closeError instanceof Error ? closeError.message : String(closeError)
      }`
    }
    this.entries.delete(sessionId)
    this.buffers.remove(sessionId)
    return message
  }

  /**
   * 共享的 session 启动流程（openSession 内部复用）。
   * turnQueue 必须已由 attachTurnQueue 挂载（含历史事件）；这里只负责构建 prompt 流、
   * 创建 session + sink 并启动。不再创建/填充 turnQueue —— 强制单一入口，防延迟挂载回归。
   */
  private startSession(entry: SessionEntry, args: OpenSessionArgs): SessionEntry {
    if (!entry.turnQueue) {
      throw new RpcError('InvalidParams', `会话 ${entry.sessionId} 的输入队列未挂载`)
    }
    // 创建 per-session message store
    if (entry.taskId && !entry.messageWriter) {
      const storePath = sessionStorePath(entry.taskId, entry.sessionId)
      const writer = new SessionMessageWriter(entry.sessionId, storePath)
      try {
        entry.messageReader = new SessionMessageReader(entry.sessionId, storePath)
        entry.messageWriter = writer
        entry.messageStorePath = storePath
        // 压缩计数以 store 为准重建（daemon 重启/resume 后不丢）。
        entry.compactionCount = entry.messageReader.countCompactions()
      } catch (error) {
        writer.close()
        throw error
      }
    }

    const sink = createBufferSink(entry, this.makeSinkCleanup())
    const session = createLongLivedSession(
      { sessionId: args.sessionId, runtimeSession: args.runtimeSession! },
      sink,
    )
    entry.session = session
    // 如果 Runtime 在 createSession 期间已经宣告 turn 开始（reopen 竞态），不要覆盖为 idle。
    if (entry.status !== 'turn_running') {
      entry.status = 'idle'
    }
    this.scheduleIdleCheck(args.sessionId)
    this.publishStatus(args.sessionId, entry.status)
    return entry
  }

  async interrupt(sessionId: number): Promise<void> {
    const entry = this.requireEntry(sessionId)
    if (entry.status === 'preparing' || entry.status === 'opening') {
      throw new RpcError(
        'SessionNotReady',
        `会话 ${sessionId} 仍处于${sessionStatusLabel(entry.status)}状态`,
      )
    }
    this.touch(sessionId)
    await entry.session.interrupt()
  }

  /**
   * 先封住 Session，供会杀死 Runtime 进程的调用方建立有意关闭边界。
   * 此后 Runtime consumer 的 error terminal 不得抢先走 dead cleanup。
   */
  beginClose(sessionId: number): boolean {
    const entry = this.entries.get(sessionId)
    if (!entry || entry.status === 'closing') return false
    entry.status = 'closing'
    this.publishStatus(sessionId, 'closing')
    this.idleTimers.cancel(sessionId)
    this.cancelPromptDriver(sessionId)
    entry.turnQueue?.close()
    return true
  }

  close(
    sessionId: number,
    terminalDetails: Record<string, unknown> & { closeCause?: SessionCloseCause } = {},
  ): Promise<ScopeCleanupOutcome | undefined> {
    const entry = this.entries.get(sessionId)
    if (!entry) return Promise.resolve(undefined)
    if (!entry.closePromise) {
      const attempt = this.performClose(entry, sessionId, terminalDetails)
      entry.closePromise = attempt
      void attempt.catch(() => {
        if (this.entries.get(sessionId) === entry && entry.closePromise === attempt) {
          entry.closePromise = undefined
        }
      })
    }
    return entry.closePromise
  }

  private async performClose(
    entry: SessionEntry,
    sessionId: number,
    terminalDetails: Record<string, unknown> & { closeCause?: SessionCloseCause },
  ): Promise<ScopeCleanupOutcome | undefined> {
    const closingNotice =
      typeof terminalDetails.notice === 'string' && terminalDetails.notice.length > 0
        ? terminalDetails.notice
        : undefined
    // worker close 失败时终态由 Daemon 兜底写；暂存 notice/closeCause 让兜底路径也能带上原因。
    entry.closingNotice = closingNotice
    entry.closingCause =
      typeof terminalDetails.closeCause === 'string' ? terminalDetails.closeCause : undefined
    if (entry.status === 'preparing' || entry.status === 'opening') {
      console.log(
        `[session-registry] closing ${entry.status} session ${sessionId} (SDK not yet started)`,
      )
    }
    const closeInfo: SessionCloseInfo = {
      closeCause: terminalDetails.closeCause ?? 'manual',
      status: entry.status,
      lastActiveAt: entry.lastActiveAt,
      lastTurnAt: entry.lastTurnAt,
      lastRuntimeOutputAt: entry.lastRuntimeOutputAt,
    }
    this.beginClose(sessionId)

    // Stop the Runtime before persisting the terminal. Closing is an irreversible
    // output boundary: sink ignores every late output/terminal while closing.
    let runtimeCloseError: unknown
    let cleanupOutcome: ScopeCleanupOutcome | undefined
    const failure = terminalDetails.failure as { code: string; message: string } | undefined
    if (entry.session) {
      try {
        await this.closeRuntimeOnce(entry, {
          closeInfo,
          details: terminalDetails,
          ...(failure === undefined ? {} : { failure }),
        })
        cleanupOutcome = entry.session.getCleanupOutcome?.()
      } catch (error) {
        runtimeCloseError = error
      }
    }

    // 失败收口且关闭本身成功：终态已由 Runtime 按根因写成 dead，这里只释放资源，
    // 不能再投影一条 closed。关闭抛错时不能早返回——要走下面的 failWorkerSessionWithCode
    // 兜底（reconcile + 落库），否则会出现「会话 failed 但一张失败卡片都没有」。
    if (failure !== undefined && runtimeCloseError === undefined) {
      entry.buffer.markCompleted()
      this.releaseMessageResources(entry)
      this.entries.delete(sessionId)
      this.buffers.remove(sessionId)
      return cleanupOutcome
    }

    if (this.isManagedWorker(entry) && !entry.messageWriter) {
      if (runtimeCloseError !== undefined) {
        if (
          runtimeCloseError instanceof RpcError &&
          runtimeCloseError.code === 'MessageProjectionFailed'
        ) {
          console.error(
            `[session-registry] final Worker message projection failed for ${sessionId}:`,
            runtimeCloseError,
          )
          entry.buffer.markCompleted()
          this.releaseMessageResources(entry)
          this.entries.delete(sessionId)
          this.buffers.remove(sessionId)
          this.publishClosed(sessionId, closeInfo)
          return cleanupOutcome
        }
        // Worker shutdown owns kill/reap/scope cleanup even when its close RPC
        // fails. The process is no longer retryable, so release the Registry
        // entry and expose a failed terminal instead of retaining a dead handle.
        this.failWorkerSessionWithCode(
          sessionId,
          runtimeCloseError,
          failure === undefined ? 'RUNTIME_WORKER_CLOSE_FAILED' : 'RUNTIME_WORKER_SESSION_FAILED',
          entry.workerInstanceId,
          failure?.message,
        )
        throw runtimeCloseError
      }
      if (this.entries.has(sessionId)) {
        const error = new Error(
          `managed Worker close completed without projecting a terminal fact for session ${sessionId}`,
        )
        console.error(`[session-registry] ${error.message}`)
        entry.buffer.markCompleted()
        this.releaseMessageResources(entry)
        this.entries.delete(sessionId)
        this.buffers.remove(sessionId)
        this.publishClosed(sessionId, closeInfo)
        return cleanupOutcome
      }
      console.log(
        `[session-registry] closed session=${sessionId} cause=${closeInfo.closeCause} status=${closeInfo.status} lastActiveAt=${closeInfo.lastActiveAt} lastTurnAt=${closeInfo.lastTurnAt ?? 'none'} lastRuntimeOutputAt=${closeInfo.lastRuntimeOutputAt}`,
      )
      this.publishClosed(sessionId, closeInfo)
      return cleanupOutcome
    }

    if (runtimeCloseError !== undefined) throw runtimeCloseError

    // terminal 是已提交 control fact；projector 负责内部清理与 terminal wire。
    const timestamp = Date.now()
    if (entry.messageWriter) {
      let result: ReturnType<SessionMessageWriter['append']>
      try {
        const terminalFact = {
          type: SESSION_TERMINATED,
          reason: 'closed' as const,
          closeInfo,
          details: terminalDetails,
          ...(closingNotice ? { notice: closingNotice } : {}),
        }
        const terminalContent = JSON.stringify({
          reason: 'closed',
          closeCause: closeInfo.closeCause,
          ...(closingNotice ? { notice: closingNotice } : {}),
        })
        result = entry.messageWriter.append(
          {
            runtimeType: entry.runtimeType,
            kind: 'raw',
            contentType: 'control_fact',
            refSeq: null,
            content: JSON.stringify(terminalFact),
            createdAt: timestamp,
          },
          [
            {
              runtimeType: entry.runtimeType,
              kind: 'normalized',
              contentType: SESSION_TERMINATED,
              refSeq: null,
              content: terminalContent,
              createdAt: timestamp,
            },
          ],
        )
      } catch (err) {
        console.error(
          `[session-registry] store write failed on close ${sessionId}, not broadcasting:`,
          err,
        )
        this.failProjection(entry, err)
        return cleanupOutcome
      }
      try {
        this.projectCommitted(entry, result.committedThrough, result.normalizedMessages)
      } catch (projectionError) {
        this.failMessageStream(entry, projectionError)
        console.error(
          `[session-registry] final message projection failed on close ${sessionId}:`,
          projectionError,
        )
        entry.buffer.markCompleted()
        this.releaseMessageResources(entry)
        this.entries.delete(sessionId)
        this.buffers.remove(sessionId)
        this.publishClosed(sessionId, closeInfo)
        return cleanupOutcome
      }
    } else {
      console.error(`[session-registry] no store for session ${sessionId} on close`)
    }
    // Projector terminal effect owns normal-path cleanup. The no-projector
    // fallback still needs the legacy cleanup because it has no durable effect.
    if (!entry.projector) {
      entry.buffer.markCompleted()
      this.releaseMessageResources(entry)
      this.entries.delete(sessionId)
      this.buffers.remove(sessionId)
    }

    // 通知上层更新 DB 的 endedAt（与 onSessionDead 互斥）
    console.log(
      `[session-registry] closed session=${sessionId} cause=${closeInfo.closeCause} status=${closeInfo.status} lastActiveAt=${closeInfo.lastActiveAt} lastTurnAt=${closeInfo.lastTurnAt ?? 'none'} lastRuntimeOutputAt=${closeInfo.lastRuntimeOutputAt}`,
    )
    this.publishClosed(sessionId, closeInfo)
    return cleanupOutcome
  }

  /** Close every active runtime and aggregate failures after all cleanup attempts complete. */
  async closeAll(
    terminalDetails: Record<string, unknown> & { closeCause?: SessionCloseCause } = {},
  ): Promise<void> {
    const errors: unknown[] = []
    for (const sessionId of [...this.entries.keys()]) {
      try {
        await this.close(sessionId, terminalDetails)
      } catch (error) {
        errors.push(error)
      }
    }
    if (errors.length > 0) throw new AggregateError(errors, 'failed to close all sessions')
  }

  /** 刷新活跃时间戳（任意 RPC / WS 事件都应调用一次） */
  touch(sessionId: number): void {
    const entry = this.entries.get(sessionId)
    if (!entry) return
    entry.lastActiveAt = this.now()
    this.scheduleIdleCheck(sessionId)
  }

  /**
   * 上一代终态携带的熔断诊断（Task 43445）。
   *
   * 只读 durable 的 raw `control_fact`：最近一条 `SessionTerminated` 就是上一代的
   * 结束原因，normalized 行只是界面投影，不参与判定。读取失败按 best-effort 返回 null。
   */
  lastTerminalNotice(sessionId: number): string | null {
    const entry = this.entries.get(sessionId)
    const reader = entry?.messageReader
    if (!reader) return null
    try {
      const facts = reader.listControlFacts(0)
      for (let i = facts.length - 1; i >= 0; i -= 1) {
        const content = facts[i].content as { type?: unknown } | null
        if (content?.type !== SESSION_TERMINATED) continue
        return terminalNotice(content)
      }
      return null
    } catch (error) {
      console.error(`[session-registry] lastTerminalNotice failed for ${sessionId}:`, error)
      return null
    }
  }

  /** 把系统合成提醒排入 turn 队列；best-effort，不改 close/kill 结果（Task 43445）。 */
  enqueueSessionNotice(sessionId: number, text: string): void {
    const entry = this.entries.get(sessionId)
    if (!entry?.turnQueue || entry.turnQueue.isClosed()) return
    try {
      entry.turnQueue.push({ kind: 'synthetic-prompt', text, source: 'session-notice' })
    } catch (error) {
      console.error(`[session-registry] enqueueSessionNotice failed for ${sessionId}:`, error)
    }
  }

  /** 将用户输入写入 store + 广播（入 turn 队列前同步完成） */
  writeUserPrompt(sessionId: number, text: string): void {
    const entry = this.entries.get(sessionId)
    if (!entry?.messageWriter) return
    let result: ReturnType<SessionMessageWriter['append']>
    try {
      const rawContent = JSON.stringify({ role: 'user', content: text })
      const normContent = JSON.stringify({ text })
      result = entry.messageWriter.append(
        {
          runtimeType: entry.runtimeType,
          kind: 'raw',
          contentType: 'user_prompt',
          refSeq: null,
          content: rawContent,
        },
        [
          {
            runtimeType: entry.runtimeType,
            kind: 'normalized',
            contentType: 'user_prompt',
            refSeq: null,
            content: normContent,
          },
        ],
      )
    } catch (err) {
      console.error(`[session-registry] writeUserPrompt failed for ${sessionId}:`, err)
      this.failProjection(entry, err)
      return
    }
    try {
      this.projectCommitted(entry, result.committedThrough, result.normalizedMessages)
    } catch (projectionError) {
      this.failMessageStream(entry, projectionError)
      console.error(
        `[session-registry] user prompt projection failed for ${sessionId}:`,
        projectionError,
      )
    }
  }

  /** 注册 prompt driver handle，供生命周期管理 */
  setPromptDriver(sessionId: number, handle: PromptDriverHandle): void {
    this.promptDrivers.set(sessionId, handle)
  }

  /** 取消 prompt driver（close 前调用） */
  private cancelPromptDriver(sessionId: number): void {
    const handle = this.promptDrivers.get(sessionId)
    if (handle) {
      handle.cancel()
      this.promptDrivers.delete(sessionId)
    }
  }

  /** 标记 session 失败；返回 false 表示已有关闭流程拥有终态。 */
  markSessionFailed(sessionId: number, reason: string, cause?: unknown): boolean {
    const entry = this.entries.get(sessionId)
    if (!entry) return false
    if (entry.status === 'closing') return false

    const prevStatus = entry.status
    entry.status = 'closing'
    this.idleTimers.cancel(sessionId)
    this.cancelPromptDriver(sessionId)

    // Write terminal to store + buffer so subscribers see the failure
    const timestamp = Date.now()
    if (entry.messageWriter) {
      try {
        const terminalFact = {
          type: SESSION_TERMINATED,
          reason: 'dead' as const,
          code: 'SESSION_FAILED',
          message: reason,
          ...(cause === undefined ? {} : { cause: JSON.parse(serializeRawForStore(cause)) }),
        }
        const terminalContent = JSON.stringify({
          reason: 'dead',
          code: 'SESSION_FAILED',
          message: reason,
        })
        const result = entry.messageWriter.append(
          {
            runtimeType: entry.runtimeType,
            kind: 'raw',
            contentType: 'control_fact',
            refSeq: null,
            content: JSON.stringify(terminalFact),
            createdAt: timestamp,
          },
          [
            {
              runtimeType: entry.runtimeType,
              kind: 'normalized',
              contentType: SESSION_TERMINATED,
              refSeq: null,
              content: terminalContent,
              createdAt: timestamp,
            },
          ],
        )
        this.projectCommitted(entry, result.committedThrough, result.normalizedMessages)
      } catch (err) {
        console.error(
          `[session-registry] store write failed on markSessionFailed ${sessionId}:`,
          err,
        )
        this.failProjection(entry, err)
        return true
      }
    } else {
      console.error(`[session-registry] no store for session ${sessionId} on markSessionFailed`)
    }
    if (!entry.projector) {
      entry.buffer.markCompleted()
      this.entries.delete(sessionId)
      this.buffers.remove(sessionId)
    }

    this.publishStatus(sessionId, 'closing')

    // 失败收口：根因随这一次 close 交给 Runtime；后面的 failRuntime → performClose 会复用
    // 同一个 promise，worker 只收到一次 close（第二次会被 409 拒掉、顶掉根因终态）。
    void this.closeRuntimeOnce(entry, {
      failure: { code: 'RUNTIME_WORKER_SESSION_FAILED', message: reason },
    }).catch((closeError) => {
      if (this.isManagedWorker(entry) && !entry.messageWriter) {
        this.releaseFailedWorkerSession(sessionId, closeError)
      }
    })

    // Close turnQueue
    if (entry.turnQueue) {
      try {
        entry.turnQueue.close()
      } catch {
        /* best-effort */
      }
    }

    this.promptDrivers.delete(sessionId)

    // Notify upper layer — DB cleanup + WS broadcast
    this.publishDead(sessionId, {
      code: 'SESSION_FAILED',
      message: reason,
    })

    console.error(
      `[session-registry] session ${sessionId} marked as failed (prev_status=${prevStatus}): ${reason}`,
    )
    return true
  }

  private isManagedWorker(entry: SessionEntry): boolean {
    return entry.managedWorker === true
  }

  /** Active local runs must project the exact committed interval; legacy test entries have no store. */
  private projectCommitted(
    entry: SessionEntry,
    committedThrough: number | undefined,
    fallbackMessages: import('./message-store/types').NormalizedSessionMessage[],
  ): void {
    if (entry.projector) {
      if (committedThrough === undefined) {
        throw new Error(`missing committedThrough for session ${entry.sessionId}`)
      }
      entry.projector.projectThrough(committedThrough)
      return
    }
    for (const message of fallbackMessages) {
      entry.buffer.broadcast(normalizedSessionMessageToSequencedEvent(message))
    }
  }

  /** Reader/projector faults are local to the message stream; Runtime remains active. */
  private failProjection(entry: SessionEntry, error: unknown): void {
    if (!this.entries.has(entry.sessionId)) return
    let message = error instanceof Error ? error.message : String(error)
    entry.buffer.markCompleted()
    this.idleTimers.cancel(entry.sessionId)
    this.cancelPromptDriver(entry.sessionId)
    entry.turnQueue?.close()
    try {
      this.releaseMessageResources(entry)
    } catch (closeError) {
      message = `${message}; message resource cleanup failed: ${
        closeError instanceof Error ? closeError.message : String(closeError)
      }`
    }
    this.entries.delete(entry.sessionId)
    this.buffers.remove(entry.sessionId)
    this.publishDead(entry.sessionId, {
      code: 'MESSAGE_PROJECTION_FAILED',
      message,
    })
  }

  /** Reader/projector faults terminate only the current message stream. */
  private failMessageStream(entry: SessionEntry, error: unknown): void {
    if (!this.entries.has(entry.sessionId)) return
    entry.buffer.fail(error)
  }

  /** Fails an active session when any readonly projection consumer detects a store fault. */
  failMessageStore(sessionId: number, error: unknown): void {
    const entry = this.entries.get(sessionId)
    if (entry) {
      entry.buffer.fail(error)
      console.error(`[session-registry] message store read failed for ${sessionId}:`, error)
    }
  }

  /** 构建 createBufferSink 所需的 cleanup 对象 */
  private makeSinkCleanup() {
    return {
      entries: this.entries,
      buffers: this.buffers,
      clearIdleTimer: (sessionId: number) => this.idleTimers.cancel(sessionId),
      releaseMessageResources: (entry: SessionEntry) => this.releaseMessageResources(entry),
      onMessageStoreError: (entry: SessionEntry, error: unknown) =>
        this.failMessageStore(entry.sessionId, error),
      onSessionDead: (sessionId: number, error: { code: string; message: string }) =>
        this.publishDead(sessionId, error),
      onTurnError: (sessionId: number, error: { code: string; message: string }) =>
        this.publishTurnError(sessionId, error),
      onStatusChange: (sessionId: number, status: SessionEntryStatus) =>
        this.publishStatus(sessionId, status),
      onInputConsumed: (sessionId: number, inputId: string) =>
        this.recordInputConsumed(sessionId, inputId),
      onTurnEnded: (sessionId: number, outcome: 'completed' | 'turn-error') => {
        this.recordTurnSettled(sessionId)
        this.contextResetCandidateHandler?.(sessionId, outcome)
      },
      onReplyReminderCandidate: (sessionId: number) =>
        this.replyReminderCandidateHandler?.(sessionId),
      onBriefingDueCandidate: (sessionId: number) => this.briefingDueCandidateHandler?.(sessionId),
      scheduleIdleTimer: (sessionId: number) => this.scheduleIdleCheck(sessionId),
      onProjectedLifecycle: (event: ProjectedSessionLifecycleEvent) => {
        for (const listener of this.projectedLifecycleListeners) {
          try {
            listener(event)
          } catch (error) {
            console.error('[session-registry] projected lifecycle listener failed:', error)
          }
        }
      },
    }
  }

  /** Stops all reader-side activity before closing the only writer and releasing its lease. */
  private releaseMessageResources(entry: SessionEntry): void {
    this.turnBaselines.delete(entry.sessionId)
    this.releaseTurnWaiters(entry.sessionId)
    const errors: unknown[] = []
    entry.projector = undefined
    try {
      entry.messageReader?.close()
    } catch (error) {
      errors.push(error)
    }
    entry.messageReader = undefined
    try {
      entry.messageWriter?.close()
    } catch (error) {
      errors.push(error)
    }
    entry.messageWriter = undefined
    entry.messageStorePath = undefined
    if (errors.length > 0) throw new AggregateError(errors, 'failed to release message resources')
  }

  private scheduleIdleCheck(sessionId: number): void {
    const entry = this.entries.get(sessionId)
    if (!entry) return
    if (
      entry.status === 'preparing' ||
      entry.status === 'opening' ||
      entry.status === 'closing' ||
      hasActiveWork(entry)
    ) {
      this.idleTimers.cancel(sessionId)
      return
    }
    this.idleTimers.schedule(sessionId, () => {
      const current = this.entries.get(sessionId)
      if (
        !current ||
        current.status === 'preparing' ||
        current.status === 'opening' ||
        current.status === 'closing' ||
        hasActiveWork(current)
      ) {
        return
      }
      void this.close(sessionId, { closeCause: 'idle_timeout' }).catch(() => {
        /* best-effort close */
      })
    })
  }

  private requireEntry(sessionId: number): SessionEntry {
    const entry = this.entries.get(sessionId)
    if (!entry) throw new RpcError('SessionNotFound', `会话 ${sessionId} 不存在`)
    return entry
  }
}

function errorDetails(error: unknown): Record<string, unknown> {
  if (!(error instanceof Error)) return { value: error }
  const details: Record<string, unknown> = { name: error.name, message: error.message }
  for (const property of Object.getOwnPropertyNames(error)) {
    details[property] = Reflect.get(error, property)
  }
  return details
}
