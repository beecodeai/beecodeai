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
import { IdleTimerManager } from './idle-timer'
import {
  failMessageStore,
  failMessageStream,
  makeSinkCleanup,
  releaseMessageResources,
  writeUserPrompt,
} from './message-commit'
import type { SessionRegistryHost } from './registry-host'
import {
  beginClose,
  close,
  closeAll,
  interrupt,
  listTurnRunningEntries,
  markSessionFailed,
  settleBackgroundAfterInterrupt,
} from './session-close'
import { SessionLifecycleEvents } from './session-events'
import { scheduleIdleCheck, touch } from './session-idle'
import { enqueueSessionNotice, lastTerminalNotice } from './session-notices'
import {
  attachTurnQueue,
  discardOpeningSession,
  discardWorkerSetupSession,
  openSession,
  openWorkerSession,
  projectWorkerMessages,
  registerPlaceholder,
} from './session-open'
import { type InputConsumptionOutcome, SessionWaits } from './session-waits'
import type { BufferSinkCleanup } from './sink-factory'
import type { QueuedTaskEvent, TurnQueue } from './turn-queue'
import type {
  OpenSessionArgs,
  OpenWorkerSessionArgs,
  ProjectedSessionLifecycleEvent,
  SessionCloseCause,
  SessionCloseInfo,
  SessionEntry,
  SessionEntryStatus,
  SessionRegistryOptions,
} from './types'
import { failWorkerSession, persistWorkerDeadTerminal } from './worker-terminal'

export type { SessionRegistryOptions } from './types'

export class SessionRegistry {
  private readonly entries = new Map<number, SessionEntry>()
  private readonly promptDrivers = new Map<number, PromptDriverHandle>()
  private readonly buffers: SessionStreamBufferManager
  private readonly idleTimers: IdleTimerManager
  private readonly now: () => number
  /** 生命周期事件（状态/关闭/死亡/投影）的广播与订阅。 */
  private readonly events: SessionLifecycleEvents
  /** 拆出模块共用的内部依赖面（构造时组装一次）。 */
  private readonly host: SessionRegistryHost
  /** 输入回执 / turn 终态 / turn 起始水位的等待与计数（状态在协作对象里）。 */
  private readonly waits: SessionWaits = new SessionWaits((sessionId) =>
    this.entries.has(sessionId),
  )
  constructor(opts: SessionRegistryOptions = {}) {
    this.buffers = new SessionStreamBufferManager()
    this.idleTimers = new IdleTimerManager(opts.idleTimeoutMs ?? getIdleTimeoutMs())
    this.now = opts.now ?? Date.now
    this.events = new SessionLifecycleEvents({
      onSessionDead: opts.onSessionDead,
      onTurnError: opts.onTurnError,
      onSessionClosed: opts.onSessionClosed,
      onStatusChange: opts.onStatusChange,
      releaseWaiters: (sessionId) => this.waits.releaseTurnWaiters(sessionId),
    })
    // 拆出去的模块共用的内部依赖面：只组装一次，各模块按自己的窄接口取用。
    this.host = {
      entries: this.entries,
      promptDrivers: this.promptDrivers,
      buffers: this.buffers,
      idleTimers: this.idleTimers,
      events: this.events,
      now: () => this.now(),
      touch: (sessionId) => this.touch(sessionId),
      scheduleIdleCheck: (sessionId) => this.scheduleIdleCheck(sessionId),
      cancelPromptDriver: (sessionId) => this.cancelPromptDriver(sessionId),
      close: (sessionId, details) => this.close(sessionId, details),
      releaseMessageResources: (entry) => this.releaseMessageResources(entry),
      makeSinkCleanup: () => this.makeSinkCleanup(),
      failMessageStream: (entry, error) => this.failMessageStream(entry, error),
      failMessageStore: (sessionId, error) => this.failMessageStore(sessionId, error),
      publishStatus: (sessionId, status) => this.publishStatus(sessionId, status),
      publishClosed: (sessionId, info) => this.publishClosed(sessionId, info),
      publishDead: (sessionId, error) => this.publishDead(sessionId, error),
      publishTerminalFallback: (sessionId, error) => this.publishTerminalFallback(sessionId, error),
      publishTurnError: (sessionId, error) => this.publishTurnError(sessionId, error),
      publishProjectedLifecycle: (event) => this.events.publishProjectedLifecycle(event),
      recordInputConsumed: (sessionId, inputId) => this.recordInputConsumed(sessionId, inputId),
      recordTurnSettled: (sessionId) => this.recordTurnSettled(sessionId),
      clearTurnBaseline: (sessionId) => this.waits.clearTurnBaseline(sessionId),
      releaseTurnWaiters: (sessionId) => this.waits.releaseTurnWaiters(sessionId),
      isManagedWorker: (entry) => this.isManagedWorker(entry),
      requireEntry: (sessionId) => this.requireEntry(sessionId),
      cancelIdleTimer: (sessionId) => this.idleTimers.cancel(sessionId),
      contextResetCandidate: (sessionId, outcome) =>
        this.events.contextResetCandidate(sessionId, outcome),
      replyReminderCandidate: (sessionId) => this.events.replyReminderCandidate(sessionId),
      briefingDueCandidate: (sessionId) => this.events.briefingDueCandidate(sessionId),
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
    return this.events.subscribeStatus(listener)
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
  // biome-ignore lint/correctness/noUnusedPrivateClassMembers: 既有测试通过 as any 读取注册状态（见 briefing-due / reply-reminder）
  private get replyReminderCandidateHandler(): ((sessionId: number) => void) | undefined {
    return this.events.replyReminderHandler
  }

  // biome-ignore lint/correctness/noUnusedPrivateClassMembers: 既有测试通过 as any 读取注册状态（见 briefing-due / reply-reminder）
  private get briefingDueCandidateHandler(): ((sessionId: number) => void) | undefined {
    return this.events.briefingDueHandler
  }
  setReplyReminderCandidateHandler(handler: (sessionId: number) => void): void {
    this.events.setReplyReminderCandidateHandler(handler)
  }

  /** 注册 turn 终态 / 最后一个后台子代理结束后的收口检查；由 SessionComposition 设置。 */
  setBriefingDueCandidateHandler(handler: (sessionId: number) => void): void {
    this.events.setBriefingDueCandidateHandler(handler)
  }

  /** 注册 turn 终态后的上下文重置 / 用量提醒候选处理；由 SessionComposition 设置。 */
  setContextResetCandidateHandler(
    handler: (sessionId: number, outcome: 'completed' | 'turn-error') => void,
  ): void {
    this.events.setContextResetCandidateHandler(handler)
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
    return this.events.subscribeTerminalFallback(listener)
  }

  subscribeTurnError(
    listener: (sessionId: number, error: { code: string; message: string }) => void,
  ): () => void {
    return this.events.subscribeTurnError(listener)
  }

  private publishStatus(sessionId: number, status: SessionEntryStatus): void {
    this.events.publishStatus(sessionId, status)
  }

  private publishClosed(sessionId: number, info: SessionCloseInfo): void {
    this.events.publishClosed(sessionId, info)
  }

  private publishDead(sessionId: number, error: { code: string; message: string }): void {
    this.events.publishDead(sessionId, error)
  }

  private publishTerminalFallback(
    sessionId: number,
    error: { code: string; message: string },
  ): void {
    this.events.publishTerminalFallback(sessionId, error)
  }

  private publishTurnError(sessionId: number, error: { code: string; message: string }): void {
    this.events.publishTurnError(sessionId, error)
  }

  subscribeProjectedLifecycle(
    listener: (event: ProjectedSessionLifecycleEvent) => void,
  ): () => void {
    return this.events.subscribeProjectedLifecycle(listener)
  }

  /**
   * 中断已受理：worker/adapter 可能不再补 job/settled 或子代理结束事件，
   * 直接收口后台活动，避免会话永久停在 background_running。
   */
  settleBackgroundAfterInterrupt(sessionId: number): void {
    settleBackgroundAfterInterrupt(this.host, sessionId)
  }

  /**
   * 列出有活动工作（回合或后台子代理）的 entry，供 StallDetector 遍历。
   *
   * 按活动标志取，不按展示状态取：turn_error 时仍可能有子代理在跑；
   * 正在关闭的 session 排除，避免对已进入关闭流程的会话动手。
   */
  listTurnRunningEntries(): SessionEntry[] {
    return listTurnRunningEntries(this.host)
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
    return registerPlaceholder(this.host, sessionId, identity)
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
    return attachTurnQueue(this.host, sessionId)
  }

  /** Remove an opening placeholder after runtime creation failed before an active handle existed. */
  discardOpeningSession(sessionId: number): void {
    discardOpeningSession(this.host, sessionId)
  }

  /** Remove a managed Worker entry whose setup failed after Registry publication. */
  discardWorkerSetupSession(sessionId: number): void {
    discardWorkerSetupSession(this.host, sessionId)
  }

  /** 创建并启动一个新 session（复用占位 entry 或新建）。 */
  openSession(args: OpenSessionArgs): SessionEntry {
    return openSession(this.host, args)
  }

  /** Open a session whose sole message writer lives in the managed Worker process. */
  openWorkerSession(args: OpenWorkerSessionArgs): SessionEntry {
    return openWorkerSession(this.host, args)
  }

  /** Project a committed Worker watermark through the daemon's readonly reader. */
  projectWorkerMessages(sessionId: number, committedThrough: number): void {
    projectWorkerMessages(this.host, sessionId, committedThrough)
  }

  /** Reconcile every durable row before exposing an unexpected managed Worker death. */
  failWorkerSession(sessionId: number, error: unknown, workerInstanceId: string): void {
    failWorkerSession(this.host, sessionId, error, workerInstanceId)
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
    return interrupt(this.host, sessionId)
  }

  /**
   * 先封住 Session，供会杀死 Runtime 进程的调用方建立有意关闭边界。
   * 此后 Runtime consumer 的 error terminal 不得抢先走 dead cleanup。
   */
  beginClose(sessionId: number): boolean {
    return beginClose(this.host, sessionId)
  }

  close(
    sessionId: number,
    terminalDetails: Record<string, unknown> & { closeCause?: SessionCloseCause } = {},
  ): Promise<ScopeCleanupOutcome | undefined> {
    return close(this.host, sessionId, terminalDetails)
  }

  /** Close every active runtime and aggregate failures after all cleanup attempts complete. */
  async closeAll(
    terminalDetails: Record<string, unknown> & { closeCause?: SessionCloseCause } = {},
  ): Promise<void> {
    return closeAll(this.host, terminalDetails)
  }

  /** 刷新活跃时间戳（任意 RPC / WS 事件都应调用一次） */
  touch(sessionId: number): void {
    touch(this.host, sessionId)
  }

  /**
   * 上一代终态携带的熔断诊断（Task 43445）。
   *
   * 只读 durable 的 raw `control_fact`：最近一条 `SessionTerminated` 就是上一代的
   * 结束原因，normalized 行只是界面投影，不参与判定。读取失败按 best-effort 返回 null。
   */
  lastTerminalNotice(sessionId: number): string | null {
    return lastTerminalNotice(this.host, sessionId)
  }

  /** 把系统合成提醒排入 turn 队列；best-effort，不改 close/kill 结果（Task 43445）。 */
  enqueueSessionNotice(sessionId: number, text: string): void {
    enqueueSessionNotice(this.host, sessionId, text)
  }

  /** 将用户输入写入 store + 广播（入 turn 队列前同步完成） */
  /** 将用户输入写入 store + 广播（入 turn 队列前同步完成） */
  writeUserPrompt(sessionId: number, text: string): void {
    writeUserPrompt(this.host, sessionId, text)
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
    return markSessionFailed(this.host, sessionId, reason, cause)
  }

  private isManagedWorker(entry: SessionEntry): boolean {
    return entry.managedWorker === true
  }

  /** Reader/projector faults terminate only the current message stream. */
  private failMessageStream(entry: SessionEntry, error: unknown): void {
    failMessageStream(this.host, entry, error)
  }

  /** Fails an active session when any readonly projection consumer detects a store fault. */
  failMessageStore(sessionId: number, error: unknown): void {
    failMessageStore(this.host, sessionId, error)
  }

  /** 构建 createBufferSink 所需的 cleanup 对象 */
  private makeSinkCleanup(): BufferSinkCleanup {
    return makeSinkCleanup(this.host)
  }

  /** Stops all reader-side activity before closing the only writer and releasing its lease. */
  private releaseMessageResources(entry: SessionEntry): void {
    releaseMessageResources(this.host, entry)
  }

  private scheduleIdleCheck(sessionId: number): void {
    scheduleIdleCheck(this.host, sessionId)
  }

  private requireEntry(sessionId: number): SessionEntry {
    const entry = this.entries.get(sessionId)
    if (!entry) throw new RpcError('SessionNotFound', `会话 ${sessionId} 不存在`)
    return entry
  }
}
