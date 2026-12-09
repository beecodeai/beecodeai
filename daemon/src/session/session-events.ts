/**
 * 会话生命周期事件的广播与订阅。
 *
 * 状态变化、关闭、死亡、终态回退、turn 出错、投影生命周期六类事件在这里统一扇出；
 * 订阅者来自 daemon 内部（状态上报、资源监控、消息投影等）。只有这一个地方持有监听器集合，
 * 避免每个模块各自维护一套订阅。
 */

import type { ProjectedSessionLifecycleEvent, SessionCloseInfo, SessionEntryStatus } from './types'

interface LifecycleEventOptions {
  onSessionDead?: (sessionId: number, error: { code: string; message: string }) => void
  onTurnError?: (sessionId: number, error: { code: string; message: string }) => void
  onSessionClosed?: (sessionId: number, info: SessionCloseInfo) => void
  onStatusChange?: (sessionId: number, newStatus: SessionEntryStatus) => void
  /** 会话进入 closing 或死亡时先释放等待者，避免 driver 的 turn 等待悬挂。 */
  releaseWaiters(sessionId: number): void
}

export class SessionLifecycleEvents {
  private readonly statusListeners = new Set<
    (sessionId: number, status: SessionEntryStatus) => void
  >()
  /** 仅在终态事实无法落库时触发的回退通道（正常路径不触发；见 worker-terminal）。 */
  private readonly terminalFallbackListeners = new Set<
    (sessionId: number, error: { code: string; message: string }) => void
  >()
  private readonly turnErrorListeners = new Set<
    (sessionId: number, error: { code: string; message: string }) => void
  >()
  private readonly projectedLifecycleListeners = new Set<
    (event: ProjectedSessionLifecycleEvent) => void
  >()

  /** turn 终态后的候选处理器：回复提醒 / 收口检查 / 上下文重置。由 SessionComposition 注册。 */
  private replyReminderCandidateHandler?: (sessionId: number) => void
  private briefingDueCandidateHandler?: (sessionId: number) => void
  private contextResetCandidateHandler?: (
    sessionId: number,
    outcome: 'completed' | 'turn-error',
  ) => void

  constructor(private readonly options: LifecycleEventOptions) {}

  subscribeStatus(listener: (sessionId: number, status: SessionEntryStatus) => void): () => void {
    this.statusListeners.add(listener)
    return () => this.statusListeners.delete(listener)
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

  subscribeProjectedLifecycle(
    listener: (event: ProjectedSessionLifecycleEvent) => void,
  ): () => void {
    this.projectedLifecycleListeners.add(listener)
    return () => this.projectedLifecycleListeners.delete(listener)
  }

  publishStatus(sessionId: number, status: SessionEntryStatus): void {
    // 会话进入 closing 后不会再有新的 turn 边界事实：释放 driver 的 turn 等待，避免悬挂。
    if (status === 'closing') this.options.releaseWaiters(sessionId)
    this.options.onStatusChange?.(sessionId, status)
    for (const listener of this.statusListeners) listener(sessionId, status)
  }

  publishClosed(sessionId: number, info: SessionCloseInfo): void {
    this.options.onSessionClosed?.(sessionId, info)
  }

  publishDead(sessionId: number, error: { code: string; message: string }): void {
    this.options.releaseWaiters(sessionId)
    this.options.onSessionDead?.(sessionId, error)
  }

  publishTerminalFallback(sessionId: number, error: { code: string; message: string }): void {
    for (const listener of this.terminalFallbackListeners) listener(sessionId, error)
  }

  publishTurnError(sessionId: number, error: { code: string; message: string }): void {
    this.options.onTurnError?.(sessionId, error)
    for (const listener of this.turnErrorListeners) listener(sessionId, error)
  }

  publishProjectedLifecycle(event: ProjectedSessionLifecycleEvent): void {
    for (const listener of this.projectedLifecycleListeners) {
      try {
        listener(event)
      } catch (error) {
        console.error('[session-registry] projected lifecycle listener failed:', error)
      }
    }
  }

  setReplyReminderCandidateHandler(handler: (sessionId: number) => void): void {
    this.replyReminderCandidateHandler = handler
  }

  setBriefingDueCandidateHandler(handler: (sessionId: number) => void): void {
    this.briefingDueCandidateHandler = handler
  }

  setContextResetCandidateHandler(
    handler: (sessionId: number, outcome: 'completed' | 'turn-error') => void,
  ): void {
    this.contextResetCandidateHandler = handler
  }

  /** 只读访问：注册状态被 daemon 内部用于装配断言（见 briefing-due / reply-reminder 测试）。 */
  get replyReminderHandler(): ((sessionId: number) => void) | undefined {
    return this.replyReminderCandidateHandler
  }

  get briefingDueHandler(): ((sessionId: number) => void) | undefined {
    return this.briefingDueCandidateHandler
  }
  replyReminderCandidate(sessionId: number): void {
    this.replyReminderCandidateHandler?.(sessionId)
  }

  briefingDueCandidate(sessionId: number): void {
    this.briefingDueCandidateHandler?.(sessionId)
  }

  contextResetCandidate(sessionId: number, outcome: 'completed' | 'turn-error'): void {
    this.contextResetCandidateHandler?.(sessionId, outcome)
  }
}
