/**
 * SessionStreamBuffer — v4.2 session-scoped 事件缓冲区
 *
 * 按 sessionId 索引；seq 在整个 session 生命周期内单调递增。
 * 不截断历史事件，确保客户端总能用 UUID 精准定位增量。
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
  sessionId: string
  error?: { code: string; message: string }
}

export type BufferEvent = SdkBufferEvent | TerminalEvent

// ─── SequencedEvent ────────────────────────────────────────────────────

export interface SequencedEvent {
  seq: number
  sessionId: string
  timestamp: number
  event: BufferEvent
}

// ─── SessionStreamBuffer ───────────────────────────────────────────────

const WARN_THRESHOLD = 100_000

export type BufferEventCallback = (event: SequencedEvent) => void

export class SessionStreamBuffer {
  readonly sessionId: string
  completed = false
  /** 最近一次 append 的时间戳（供 ResourceMonitor 判断 turn 是否仍在产出） */
  lastAppendAt = 0
  /** 累计 append 次数（供 StallDetector/ResourceMonitor 计算输出速率） */
  appendCount = 0

  private events: SequencedEvent[] = []
  private nextSeq = 0
  /** UUID → seq 索引，加速 findSeqByUUID（O(1) 替代 O(n) 遍历） */
  private uuidToSeq = new Map<string, number>()
  private listeners = new Set<BufferEventCallback>()

  constructor(sessionId: string) {
    this.sessionId = sessionId
  }

  get size(): number {
    return this.events.length
  }

  addListener(callback: BufferEventCallback): void {
    this.listeners.add(callback)
  }

  removeListener(callback: BufferEventCallback): void {
    this.listeners.delete(callback)
  }

  /** 追加事件，返回分配的 seq */
  append(event: BufferEvent): number {
    const seq = this.nextSeq++
    const now = Date.now()
    this.lastAppendAt = now
    this.appendCount++
    const sequenced: SequencedEvent = {
      seq,
      sessionId: this.sessionId,
      timestamp: now,
      event,
    }
    this.events.push(sequenced)

    // 维护 UUID → seq 索引
    if (event.kind === 'sdk') {
      const data = event.data as Record<string, unknown>
      if (data.uuid) {
        this.uuidToSeq.set(data.uuid as string, seq)
      }
    }

    if (this.events.length > 0 && this.events.length % WARN_THRESHOLD === 0) {
      console.warn(`[session-buffer] ${this.sessionId} reached ${this.events.length} events`)
    }

    for (const listener of this.listeners) {
      try {
        listener(sequenced)
      } catch (err) {
        console.error(`[session-buffer] listener error: ${err}`)
      }
    }

    return seq
  }

  /** 获取 lastSeq 之后的事件（seq > lastSeq），events 按 seq 单调递增，二分查找 O(log n) */
  getAfterSeq(lastSeq: number): SequencedEvent[] {
    let lo = 0
    let hi = this.events.length
    while (lo < hi) {
      const mid = Math.floor((lo + hi) / 2)
      if (this.events[mid].seq <= lastSeq) {
        lo = mid + 1
      } else {
        hi = mid
      }
    }
    return this.events.slice(lo)
  }

  /** 根据 SDK message uuid 查找最后一条匹配的 seq；找不到返回 -1 */
  findSeqByUUID(uuid: string): number {
    return this.uuidToSeq.get(uuid) ?? -1
  }

  markCompleted(): void {
    this.completed = true
  }
}

// ─── SessionStreamBufferManager ────────────────────────────────────────

export class SessionStreamBufferManager {
  private buffers = new Map<string, SessionStreamBuffer>()

  create(sessionId: string): SessionStreamBuffer {
    const buffer = new SessionStreamBuffer(sessionId)
    this.buffers.set(sessionId, buffer)
    return buffer
  }

  getOrCreate(sessionId: string): SessionStreamBuffer {
    const existing = this.buffers.get(sessionId)
    if (existing) return existing
    return this.create(sessionId)
  }

  get(sessionId: string): SessionStreamBuffer | undefined {
    return this.buffers.get(sessionId)
  }

  remove(sessionId: string): void {
    this.buffers.delete(sessionId)
  }

  get activeCount(): number {
    return this.buffers.size
  }
}
