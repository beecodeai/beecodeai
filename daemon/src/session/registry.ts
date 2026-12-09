/**
 * SessionRegistry — session-scoped 注册中心
 *
 * 一个 sessionId ↔ 一个 RuntimeSessionHandle + 一个 TurnQueue<TaskEvent> + 一个 SessionStreamBuffer。
 * 类型定义见 types.ts，sink/工厂见 sink-factory.ts，idle 定时器见 idle-timer.ts。
 */

import { getIdleTimeoutMs } from '../env-config'
import { RpcError } from '../errors'
import type { ScopeCleanupOutcome } from '../resources/interface'
import type { PromptDriverHandle } from '../services/runtime-session-factory'
import { SessionStreamBufferManager } from './buffer'
import { SESSION_TERMINATED } from './control-facts'
import { IdleTimerManager } from './idle-timer'
import {
  failMessageStore,
  failMessageStream,
  type MessageCommitDeps,
  releaseMessageResources,
  writeUserPrompt,
} from './message-commit'
import { terminalNotice } from './restart-continuation'
import {
  beginClose,
  close,
  closeAll,
  interrupt,
  markSessionFailed,
  type SessionCloseDeps,
  settleBackgroundAfterInterrupt,
} from './session-close'
import {
  attachTurnQueue,
  discardOpeningSession,
  discardWorkerSetupSession,
  openSession,
  openWorkerSession,
  projectWorkerMessages,
  registerPlaceholder,
  type SessionOpenDeps,
} from './session-open'
import { type InputConsumptionOutcome, SessionWaits } from './session-waits'
import type { QueuedTaskEvent, TurnQueue } from './turn-queue'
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
import {
  failWorkerSession,
  persistWorkerDeadTerminal,
  type WorkerTerminalDeps,
} from './worker-terminal'

export type { SessionRegistryOptions } from './types'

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
  /** 输入回执 / turn 终态 / turn 起始水位的等待与计数（状态在协作对象里）。 */
  private readonly waits: SessionWaits = new SessionWaits((sessionId) =>
    this.entries.has(sessionId),
  )
  /** 消息写入/投影/失败收尾的依赖（构造时组装，随 buffers 一起就绪）。 */
  private readonly messageCommit: MessageCommitDeps
  /** worker 死亡终态兜底的依赖。 */
  private readonly workerTerminal: WorkerTerminalDeps
  /** 打开/启动会话的依赖。 */
  private readonly sessionOpen: SessionOpenDeps
  /** 关闭/中断/失败收口的依赖。 */
  private readonly sessionClose: SessionCloseDeps
  /** 由 SessionComposition 注册；未注册时 reply-reminder 为 no-op。 */
  private replyReminderCandidateHandler?: (sessionId: number) => void
  /** 由 SessionComposition 注册；未注册时收口检查为 no-op。 */
  private briefingDueCandidateHandler?: (sessionId: number) => void
  private contextResetCandidateHandler?: (
    sessionId: number,
    outcome: 'completed' | 'turn-error',
  ) => void
  constructor(opts: SessionRegistryOptions = {}) {
    this.buffers = new SessionStreamBufferManager()
    this.idleTimers = new IdleTimerManager(opts.idleTimeoutMs ?? getIdleTimeoutMs())
    this.now = opts.now ?? Date.now
    this.onSessionDead = opts.onSessionDead
    this.onTurnError = opts.onTurnError
    this.onSessionClosed = opts.onSessionClosed
    this.onStatusChange = opts.onStatusChange
    this.messageCommit = {
      entries: this.entries,
      buffers: this.buffers,
      idleTimers: this.idleTimers,
      cancelPromptDriver: (sessionId) => this.cancelPromptDriver(sessionId),
      publishDead: (sessionId, error) => this.publishDead(sessionId, error),
      clearTurnBaseline: (sessionId) => this.waits.clearTurnBaseline(sessionId),
      releaseTurnWaiters: (sessionId) => this.waits.releaseTurnWaiters(sessionId),
    }
    this.workerTerminal = {
      entries: this.entries,
      buffers: this.buffers,
      idleTimers: this.idleTimers,
      isManagedWorker: (entry) => this.isManagedWorker(entry),
      cancelPromptDriver: (sessionId) => this.cancelPromptDriver(sessionId),
      publishDead: (sessionId, error) => this.publishDead(sessionId, error),
      publishTerminalFallback: (sessionId, error) => this.publishTerminalFallback(sessionId, error),
      releaseMessageResources: (entry) => this.releaseMessageResources(entry),
    }
    this.sessionOpen = {
      entries: this.entries,
      buffers: this.buffers,
      idleTimers: this.idleTimers,
      now: () => this.now(),
      scheduleIdleCheck: (sessionId) => this.scheduleIdleCheck(sessionId),
      cancelPromptDriver: (sessionId) => this.cancelPromptDriver(sessionId),
      releaseMessageResources: (entry) => this.releaseMessageResources(entry),
      makeSinkCleanup: () => this.makeSinkCleanup(),
      publishStatus: (sessionId, status) => this.publishStatus(sessionId, status),
      isManagedWorker: (entry) => this.isManagedWorker(entry),
      failMessageStream: (entry, error) => this.failMessageStream(entry, error),
      requireEntry: (sessionId) => this.requireEntry(sessionId),
    }
    this.sessionClose = {
      entries: this.entries,
      promptDrivers: this.promptDrivers,
      buffers: this.buffers,
      idleTimers: this.idleTimers,
      messageCommit: this.messageCommit,
      workerTerminal: this.workerTerminal,
      scheduleIdleCheck: (sessionId) => this.scheduleIdleCheck(sessionId),
      cancelPromptDriver: (sessionId) => this.cancelPromptDriver(sessionId),
      publishStatus: (sessionId, status) => this.publishStatus(sessionId, status),
      publishClosed: (sessionId, info) => this.publishClosed(sessionId, info),
      publishDead: (sessionId, error) => this.publishDead(sessionId, error),
      isManagedWorker: (entry) => this.isManagedWorker(entry),
      touch: (sessionId) => this.touch(sessionId),
      requireEntry: (sessionId) => this.requireEntry(sessionId),
    }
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
    return this.waits.turnSettledCount(sessionId)
  }

  /**
   * 本 active run 已成功压缩次数。物化时从 message store 重建（部分索引，O(1)），
   * 之后每投影到一条 context_compaction 标记 +1（sink 的 broadcast 单点）。
   * 用量提醒据此识别压缩周期，重置请求据此记录压缩次数。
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
    this.waits.recordTurnBaseline(sessionId, eventId)
  }

  /** 当前 turn 起始水位；尚未开始 turn 时返回 undefined。 */
  turnBaseline(sessionId: number): number | undefined {
    return this.waits.turnBaseline(sessionId)
  }

  /**
   * 等待某条输入（`inputId`）的消费回执。
   *
   * 只在确定性事实处 settle：`consumed`（runtime 产 `InputConsumed`）或
   * `unavailable`（会话在回执前 close/dead，调用方**不得**据此提交水位，恢复后重投）。
   * 不设时间上界——超时无法判断 runtime 是否健康，且会误杀合法的长 turn。
   */
  waitForInputConsumed(sessionId: number, inputId: string): Promise<InputConsumptionOutcome> {
    return this.waits.waitForInputConsumed(sessionId, inputId)
  }

  /** 释放一个不再需要的 input 回执 waiter（例如 prompt 被 dropped/failed）。 */
  abandonInputConsumed(sessionId: number, inputId: string): void {
    this.waits.abandonInputConsumed(sessionId, inputId)
  }

  /** 等待该 session 的下一轮 turn 终态（相对 `observed` 计数）；会话不可用时立即返回。 */
  waitForTurnSettled(sessionId: number, observed: number): Promise<void> {
    return this.waits.waitForTurnSettled(sessionId, observed)
  }

  private recordInputConsumed(sessionId: number, inputId: string): void {
    this.waits.recordInputConsumed(sessionId, inputId)
  }

  private recordTurnSettled(sessionId: number): void {
    this.waits.recordTurnSettled(sessionId)
  }

  /** 会话不可用时释放全部等待者；input 回执用 `unavailable` 明确「未被消费」。 */
  private releaseTurnWaiters(sessionId: number): void {
    this.waits.releaseTurnWaiters(sessionId)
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
    settleBackgroundAfterInterrupt(this.sessionClose, sessionId)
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
    return registerPlaceholder(this.sessionOpen, sessionId, identity)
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
    return attachTurnQueue(this.sessionOpen, sessionId)
  }

  /** Remove an opening placeholder after runtime creation failed before an active handle existed. */
  discardOpeningSession(sessionId: number): void {
    discardOpeningSession(this.sessionOpen, sessionId)
  }

  /** Remove a managed Worker entry whose setup failed after Registry publication. */
  discardWorkerSetupSession(sessionId: number): void {
    discardWorkerSetupSession(this.sessionOpen, sessionId)
  }

  /** 创建并启动一个新 session（复用占位 entry 或新建）。 */
  openSession(args: OpenSessionArgs): SessionEntry {
    return openSession(this.sessionOpen, args)
  }

  /** Open a session whose sole message writer lives in the managed Worker process. */
  openWorkerSession(args: OpenWorkerSessionArgs): SessionEntry {
    return openWorkerSession(this.sessionOpen, args)
  }

  /** Project a committed Worker watermark through the daemon's readonly reader. */
  projectWorkerMessages(sessionId: number, committedThrough: number): void {
    projectWorkerMessages(this.sessionOpen, sessionId, committedThrough)
  }

  /** Reconcile every durable row before exposing an unexpected managed Worker death. */
  failWorkerSession(sessionId: number, error: unknown, workerInstanceId: string): void {
    failWorkerSession(this.workerTerminal, sessionId, error, workerInstanceId)
  }

  // biome-ignore lint/correctness/noUnusedPrivateClassMembers: registry.test.ts 通过 as any 调用它验证兜底落库
  private persistWorkerDeadTerminal(
    entry: SessionEntry,
    code: string,
    message: string,
    workerInstanceId?: string,
  ): { message: string; committed: boolean } {
    return persistWorkerDeadTerminal(entry, code, message, workerInstanceId)
  }

  /**
   * 共享的 session 启动流程（openSession 内部复用）。
   * turnQueue 必须已由 attachTurnQueue 挂载（含历史事件）；这里只负责构建 prompt 流、
   * 创建 session + sink 并启动。不再创建/填充 turnQueue —— 强制单一入口，防延迟挂载回归。
   */
  async interrupt(sessionId: number): Promise<void> {
    return interrupt(this.sessionClose, sessionId)
  }

  /**
   * 先封住 Session，供会杀死 Runtime 进程的调用方建立有意关闭边界。
   * 此后 Runtime consumer 的 error terminal 不得抢先走 dead cleanup。
   */
  beginClose(sessionId: number): boolean {
    return beginClose(this.sessionClose, sessionId)
  }

  close(
    sessionId: number,
    terminalDetails: Record<string, unknown> & { closeCause?: SessionCloseCause } = {},
  ): Promise<ScopeCleanupOutcome | undefined> {
    return close(this.sessionClose, sessionId, terminalDetails)
  }

  /** Close every active runtime and aggregate failures after all cleanup attempts complete. */
  async closeAll(
    terminalDetails: Record<string, unknown> & { closeCause?: SessionCloseCause } = {},
  ): Promise<void> {
    return closeAll(this.sessionClose, terminalDetails)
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
  /** 将用户输入写入 store + 广播（入 turn 队列前同步完成） */
  writeUserPrompt(sessionId: number, text: string): void {
    writeUserPrompt(this.messageCommit, sessionId, text)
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
    return markSessionFailed(this.sessionClose, sessionId, reason, cause)
  }

  private isManagedWorker(entry: SessionEntry): boolean {
    return entry.managedWorker === true
  }

  /** Reader/projector faults terminate only the current message stream. */
  private failMessageStream(entry: SessionEntry, error: unknown): void {
    failMessageStream(this.messageCommit, entry, error)
  }

  /** Fails an active session when any readonly projection consumer detects a store fault. */
  failMessageStore(sessionId: number, error: unknown): void {
    failMessageStore(this.messageCommit, sessionId, error)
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
    releaseMessageResources(this.messageCommit, entry)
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
