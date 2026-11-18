/**
 * SessionStreamBuffer — v4.3 live broadcast relay
 *
 * 退化后职责：将 store-sequenced 的 normalized 事件广播给 WS listeners。
 * seq 来源于 store，buffer 不再分配 seq。
 * events[] 内存数组已移除——历史回放走 store，live 广播走 listener。
 */

import type { SDKMessage } from '@anthropic-ai/claude-agent-sdk'

// ─── BufferEvent 类型 ──────────────────────────────────────────────────

interface SdkBufferEvent {
  kind: 'sdk'
  data: SDKMessage
}

interface TerminalEvent {
  kind: 'terminal'
  reason: 'dead' | 'closed'
  sessionId: number
  closeCause?: string
  /** 资源熔断/停滞诊断文案（Task 43445）。 */
  notice?: string
  error?: { code: string; message: string }
}

interface ControlFactEvent {
  kind: 'control_fact'
  data:
    | import('./message-projector').TurnStartedFact
    | import('./message-projector').TurnEndedFact
    | import('./message-projector').SessionTerminalFact
    | import('./message-projector').InputConsumedFact
    | import('./message-projector').SubagentActivityChangedFact
    | import('./message-projector').JobActivityChangedFact
}

interface UserPromptEvent {
  kind: 'user_prompt'
  data: { text: string }
}

export type BufferEvent = SdkBufferEvent | TerminalEvent | UserPromptEvent | ControlFactEvent

// ─── SequencedEvent ────────────────────────────────────────────────────

export interface SequencedEvent {
  seq: number
  sessionId: number
  timestamp: number
  event: BufferEvent
}

// ─── SessionStreamBuffer ───────────────────────────────────────────────

export type BufferEventCallback = (event: SequencedEvent) => void
export type BufferErrorCallback = (error: unknown) => void
export type BufferCompletionCallback = () => void

export class SessionStreamBuffer {
  readonly sessionId: number
  completed = false
  /** 最近一次 append 的时间戳（供 ResourceMonitor 判断 turn 是否仍在产出） */
  lastAppendAt = 0
  /** 累计 append 次数（供 StallDetector/ResourceMonitor 计算输出速率） */
  appendCount = 0

  private listeners = new Set<BufferEventCallback>()
  private errorListeners = new Set<BufferErrorCallback>()
  private completionListeners = new Set<BufferCompletionCallback>()

  constructor(sessionId: number) {
    this.sessionId = sessionId
  }

  get listenerCount(): number {
    return this.listeners.size
  }

  addListener(callback: BufferEventCallback): void {
    this.listeners.add(callback)
  }

  removeListener(callback: BufferEventCallback): void {
    this.listeners.delete(callback)
  }

  addErrorListener(callback: BufferErrorCallback): void {
    this.errorListeners.add(callback)
  }

  removeErrorListener(callback: BufferErrorCallback): void {
    this.errorListeners.delete(callback)
  }

  addCompletionListener(callback: BufferCompletionCallback): void {
    this.completionListeners.add(callback)
  }

  removeCompletionListener(callback: BufferCompletionCallback): void {
    this.completionListeners.delete(callback)
  }

  fail(error: unknown): void {
    for (const listener of this.errorListeners) listener(error)
  }

  /**
   * 广播已 sequenced 的事件给所有 listeners。
   * seq 由 store 分配，buffer 只负责广播。
   */
  broadcast(event: SequencedEvent): void {
    this.lastAppendAt = Date.now()
    this.appendCount++
    for (const listener of this.listeners) {
      try {
        listener(event)
      } catch (err) {
        console.error(`[session-buffer] listener error: ${err}`)
      }
    }
  }

  markCompleted(): void {
    if (this.completed) return
    this.completed = true
    for (const listener of this.completionListeners) listener()
  }
}

// ─── SessionStreamBufferManager ────────────────────────────────────────

export class SessionStreamBufferManager {
  private buffers = new Map<number, SessionStreamBuffer>()

  create(sessionId: number): SessionStreamBuffer {
    const buffer = new SessionStreamBuffer(sessionId)
    this.buffers.set(sessionId, buffer)
    return buffer
  }

  getOrCreate(sessionId: number): SessionStreamBuffer {
    const existing = this.buffers.get(sessionId)
    if (existing) return existing
    return this.create(sessionId)
  }

  get(sessionId: number): SessionStreamBuffer | undefined {
    return this.buffers.get(sessionId)
  }

  remove(sessionId: number): void {
    this.buffers.delete(sessionId)
  }

  get activeCount(): number {
    return this.buffers.size
  }
}
