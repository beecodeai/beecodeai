/**
 * SessionRegistry — session-scoped 注册中心
 *
 * 一个 sessionId ↔ 一个 RuntimeSessionHandle + 一个 TurnQueue<TaskEvent> + 一个 SessionStreamBuffer。
 * 类型定义见 types.ts，sink/工厂见 sink-factory.ts，idle 定时器见 idle-timer.ts。
 */

import { join } from 'node:path'
import { getIdleTimeoutMs } from '../env-config'
import { RpcError } from '../errors'
import type { ScopeCleanupOutcome } from '../resources/interface'
import { cancelDelayedReplyReminder } from '../services/reply-reminder'
import type { PromptDriverHandle } from '../services/runtime-session-factory'
import { taskSessionsDir } from '../services/task-paths'
import { SessionStreamBufferManager } from './buffer'
import { IdleTimerManager } from './idle-timer'
import { ControlFactSchema } from './message-projector'
import { serializeRawForStore } from './message-store/schema'
import { SessionMessageReader, SessionMessageWriter } from './message-store/sqlite-store'
import { normalizedSessionMessageToSequencedEvent } from './normalized-message-event'
import { attachMessageProjection, createBufferSink, createLongLivedSession } from './sink-factory'
import { type QueuedTaskEvent, TurnQueue } from './turn-queue'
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

export type {
  ProjectedSessionLifecycleEvent,
  SessionEntry,
  SessionEntryStatus,
  SessionRegistryOptions,
} from './types'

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
  private readonly closedListeners = new Set<(sessionId: number, info: SessionCloseInfo) => void>()
  private readonly deadListeners = new Set<
    (sessionId: number, error: { code: string; message: string }) => void
  >()
  private readonly turnErrorListeners = new Set<
    (sessionId: number, error: { code: string; message: string }) => void
  >()
  private readonly projectedLifecycleListeners = new Set<
    (event: ProjectedSessionLifecycleEvent) => void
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

  subscribeClosed(listener: (sessionId: number, info: SessionCloseInfo) => void): () => void {
    this.closedListeners.add(listener)
    return () => this.closedListeners.delete(listener)
  }

  subscribeTurnError(
    listener: (sessionId: number, error: { code: string; message: string }) => void,
  ): () => void {
    this.turnErrorListeners.add(listener)
    return () => this.turnErrorListeners.delete(listener)
  }

  subscribeDead(
    listener: (sessionId: number, error: { code: string; message: string }) => void,
  ): () => void {
    this.deadListeners.add(listener)
    return () => this.deadListeners.delete(listener)
  }

  private publishStatus(sessionId: number, status: SessionEntryStatus): void {
    this.onStatusChange?.(sessionId, status)
    for (const listener of this.statusListeners) listener(sessionId, status)
  }

  private publishClosed(sessionId: number, info: SessionCloseInfo): void {
    this.onSessionClosed?.(sessionId, info)
    for (const listener of this.closedListeners) listener(sessionId, info)
  }

  private publishDead(sessionId: number, error: { code: string; message: string }): void {
    this.onSessionDead?.(sessionId, error)
    for (const listener of this.deadListeners) listener(sessionId, error)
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

  /** 列出所有 status === 'turn-running' 的 entry（供 StallDetector 遍历） */
  listTurnRunningEntries(): SessionEntry[] {
    const result: SessionEntry[] = []
    for (const entry of this.entries.values()) {
      if (entry.status === 'turn-running') result.push(entry)
    }
    return result
  }

  /** 注册占位 entry（只创建 buffer，不创建 TurnQueue 和 RuntimeSessionHandle）。 */
  registerPlaceholder(sessionId: number): SessionEntry {
    if (this.entries.has(sessionId)) {
      throw new RpcError('InvalidParams', `Session already exists: ${sessionId}`)
    }
    const buffer = this.buffers.create(sessionId)
    const entry: SessionEntry = {
      sessionId,
      agentId: 0,
      taskId: 0,
      runtimeType: '',
      session: null as never,
      turnQueue: null as never,
      buffer,
      status: 'preparing',
      lastActiveAt: this.now(),
      lastRuntimeOutputAt: 0,
      runtimeOutputCount: 0,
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
      throw new RpcError('SessionNotFound', `Session not found: ${sessionId}`)
    }
    if (entry.turnQueue) {
      throw new RpcError('InvalidParams', `Session ${sessionId} turnQueue already attached`)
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
      throw new RpcError('InvalidParams', `Session ${sessionId} is already active`)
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
      throw new RpcError('InvalidParams', `Session ${sessionId} is not a managed Worker session`)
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
    // 如果有占位 entry（status 为 preparing / opening / turn-running），复用它。
    // turnQueue 必须已由 attachTurnQueue 挂载 —— startSession 会断言，未挂载则抛错。
    // turn-running 状态：SDK 在 runtime.createSession 期间已开始消费 prompt（reopen 场景竞态）。
    if (
      existing &&
      (existing.status === 'preparing' ||
        existing.status === 'opening' ||
        existing.status === 'turn-running')
    ) {
      existing.agentId = args.agentId
      existing.taskId = args.taskId
      existing.runtimeType = args.runtimeType ?? ''
      return this.startSession(existing, args)
    } else if (existing) {
      if (existing.status === 'closing') {
        throw new RpcError('InvalidParams', `Session is closing: ${args.sessionId}`)
      }
      throw new RpcError('InvalidParams', `Session already exists: ${args.sessionId}`)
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
      lastActiveAt: this.now(),
      lastRuntimeOutputAt: 0,
      runtimeOutputCount: 0,
    }
    this.entries.set(args.sessionId, entry)
    this.attachTurnQueue(args.sessionId)
    return this.startSession(entry, args)
  }

  /** Open a session whose sole message writer lives in the managed Worker process. */
  openWorkerSession(args: OpenWorkerSessionArgs): SessionEntry {
    const entry = this.entries.get(args.sessionId)
    if (!entry) {
      throw new RpcError('SessionNotFound', `Session not found: ${args.sessionId}`)
    }
    if (entry.status !== 'preparing' && entry.status !== 'opening') {
      throw new RpcError('InvalidParams', `Session already active: ${args.sessionId}`)
    }
    if (!entry.turnQueue) {
      throw new RpcError(
        'InvalidParams',
        `Session ${entry.sessionId} turnQueue not attached (call attachTurnQueue first)`,
      )
    }
    if (entry.messageWriter || entry.messageReader || entry.projector) {
      throw new RpcError(
        'InvalidParams',
        `Session ${entry.sessionId} message resources already open`,
      )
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
      throw new RpcError('InvalidParams', `Session ${sessionId} is not a managed Worker session`)
    }
    try {
      entry.projector.projectThrough(committedThrough)
    } catch (error) {
      this.failMessageStream(entry, error)
      console.error(`[session-registry] message projection failed for ${sessionId}:`, error)
      throw new RpcError(
        'MessageProjectionFailed',
        `Message projection failed for session ${sessionId}: ${error instanceof Error ? error.message : String(error)}`,
        { sessionId, committedThrough },
      )
    }
  }

  /** Reconcile every durable row before exposing an unexpected managed Worker death. */
  failWorkerSession(sessionId: number, error: unknown, workerInstanceId: string): void {
    this.failWorkerSessionWithCode(sessionId, error, 'RUNTIME_WORKER_EXITED', workerInstanceId)
  }

  private failWorkerSessionWithCode(
    sessionId: number,
    error: unknown,
    code: string,
    workerInstanceId?: string,
  ): void {
    const entry = this.entries.get(sessionId)
    if (!entry) return
    let message = error instanceof Error ? error.message : String(error)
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
      message = this.persistWorkerDeadTerminal(entry, code, message, workerInstanceId)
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
        if (!fact.success || fact.data.type !== 'session-terminal') return false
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
  ): string {
    const storePath = entry.messageStorePath
    if (!storePath || !entry.projector) return message
    const timestamp = Date.now()
    let writer: SessionMessageWriter | undefined
    try {
      writer = new SessionMessageWriter(entry.sessionId, storePath)
      const result = writer.append(
        {
          runtimeType: entry.runtimeType,
          kind: 'raw',
          contentType: 'control_fact',
          refSeq: null,
          content: JSON.stringify({
            type: 'session-terminal',
            reason: 'dead',
            code,
            message,
            ...(workerInstanceId ? { workerInstanceId } : {}),
          }),
          createdAt: timestamp,
        },
        [
          {
            runtimeType: entry.runtimeType,
            kind: 'normalized',
            contentType: 'session_terminated',
            refSeq: null,
            content: JSON.stringify({ reason: 'dead', code, message }),
            createdAt: timestamp,
          },
        ],
      )
      entry.projector.projectThrough(result.committedThrough)
    } catch (error) {
      if (error instanceof Error && error.message.startsWith('message writer lease is held:')) {
        return message
      }
      return `${message}; dead terminal persistence failed: ${error instanceof Error ? error.message : String(error)}`
    } finally {
      try {
        writer?.close()
      } catch (error) {
        message = `${message}; dead terminal writer close failed: ${error instanceof Error ? error.message : String(error)}`
      }
    }
    return message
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
      throw new RpcError('InvalidParams', `Session ${sessionId} is not a managed Worker session`)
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
      throw new RpcError(
        'InvalidParams',
        `Session ${entry.sessionId} turnQueue not attached (call attachTurnQueue first)`,
      )
    }
    // 创建 per-session message store
    if (entry.taskId && !entry.messageWriter) {
      const storePath = join(taskSessionsDir(entry.taskId), `${entry.sessionId}.sqlite`)
      const writer = new SessionMessageWriter(entry.sessionId, storePath)
      try {
        entry.messageReader = new SessionMessageReader(entry.sessionId, storePath)
        entry.messageWriter = writer
        entry.messageStorePath = storePath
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
    // 如果 SDK 在 runtime.createSession 期间已开始消费 prompt（reopen 场景），
    // markTurnRunning 可能已将状态设为 turn-running。不要覆盖为 idle。
    if (entry.status !== 'turn-running') {
      entry.status = 'idle'
    }
    this.scheduleIdleCheck(args.sessionId)
    this.publishStatus(args.sessionId, entry.status)
    return entry
  }

  async interrupt(sessionId: number): Promise<void> {
    const entry = this.requireEntry(sessionId)
    if (entry.status === 'preparing' || entry.status === 'opening') {
      throw new RpcError('SessionNotReady', `Session ${sessionId} is still ${entry.status}`)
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
    if (entry.session) {
      try {
        await entry.session.close({ closeInfo, details: terminalDetails })
        cleanupOutcome = entry.session.getCleanupOutcome?.()
      } catch (error) {
        runtimeCloseError = error
      }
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
          'RUNTIME_WORKER_CLOSE_FAILED',
          entry.workerInstanceId,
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
          type: 'session-terminal' as const,
          reason: 'closed' as const,
          closeInfo,
          details: terminalDetails,
        }
        const terminalContent = JSON.stringify({
          reason: 'closed',
          closeCause: closeInfo.closeCause,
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
              contentType: 'session_terminated',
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

  /** 标记 turn 开始 — 更新 entry 状态并广播（Route S 路径用）。 */
  markTurnRunning(sessionId: number): void {
    const entry = this.entries.get(sessionId)
    if (!entry) return
    // 允许从任何活跃状态转换到 turn-running：
    // - idle / turn-error：正常 turn 开始
    // - opening / preparing：SDK 在 startSession 设 idle 之前就开始消费 prompt（reopen 场景竞态）
    if (
      entry.status === 'idle' ||
      entry.status === 'turn-error' ||
      entry.status === 'opening' ||
      entry.status === 'preparing'
    ) {
      entry.status = 'turn-running'
      entry.lastTurnAt = this.now()
    }
    entry.lastActiveAt = this.now()
    this.scheduleIdleCheck(sessionId)
    this.publishStatus(sessionId, entry.status)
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

  /** 标记 session 失败（prompt driver fatal / prompt() failed 触发） */
  markSessionFailed(sessionId: number, reason: string, cause?: unknown): void {
    const entry = this.entries.get(sessionId)
    if (!entry) return
    if (entry.status === 'closing') return

    const prevStatus = entry.status
    entry.status = 'closing'
    this.idleTimers.cancel(sessionId)
    this.cancelPromptDriver(sessionId)

    // Write terminal to store + buffer so subscribers see the failure
    const timestamp = Date.now()
    if (entry.messageWriter) {
      try {
        const terminalFact = {
          type: 'session-terminal' as const,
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
              contentType: 'session_terminated',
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
        return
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

    // Close session (best-effort)
    void entry.session.close().catch((closeError) => {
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
    const errors: unknown[] = []
    cancelDelayedReplyReminder(entry)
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
      entry.status === 'turn-running' ||
      entry.status === 'closing'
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
        current.status === 'turn-running'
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
    if (!entry) throw new RpcError('SessionNotFound', `Session not found: ${sessionId}`)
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
