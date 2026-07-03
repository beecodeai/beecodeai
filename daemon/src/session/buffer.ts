/**
 * SessionStreamBuffer — v4.2 session-scoped 事件缓冲区
 *
 * v4.2 与 v4.1 的差别：
 *  - TerminalEvent 简化为 `{ reason: 'dead' | 'closed', error? }`，
 *    turn 终态（completed / turn-error）改由 SDK result 消息自识，不再进 buffer
 *  - 删除 TruncatedSignal：getAfterSeq(lastSeq) 始终返回 SequencedEvent[]，
 *    截断改由 subscribe-response.result.firstAvailableSeq 暴露
 *  - keepRecentTurns 默认值从 env (BEECODEAI_KEEP_RECENT_TURNS) 读取
 *  - 删除 Callback 事件（callback requested/resolved），SDK 配置 bypassPermissions
 *
 * 仍然保留的 v4.1 特性：
 *  - 按 sessionId 索引；seq 在整个 session 生命周期内单调递增
 *  - turn 边界由 SDK result 消息识别；保留最近 keepRecentTurns 个 turn，
 *    更早的事件成段截断，firstAvailableSeq 上抬
 */

import type { SDKMessage } from '@anthropic-ai/claude-agent-sdk'
import { getKeepRecentTurns } from '../env-config'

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

export interface SessionStreamBufferOptions {
  /** 保留最近 N 个 turn 的事件；未指定时从 env 读取 */
  keepRecentTurns?: number
}

const WARN_THRESHOLD = 100_000

export type BufferEventCallback = (event: SequencedEvent) => void

export class SessionStreamBuffer {
  readonly sessionId: string
  completed = false

  private events: SequencedEvent[] = []
  private nextSeq = 0
  /** UUID → seq 索引，加速 findSeqByUUID（O(1) 替代 O(n) 遍历） */
  private uuidToSeq = new Map<string, number>()
  /** 已被截断丢弃的事件之后，buffer 中最早可用的 seq */
  private _firstAvailableSeq = 0
  /** 每个 SDKResultMessage 对应的 seq；按时间顺序记录 */
  private resultSeqs: number[] = []
  private readonly keepRecentTurns: number
  private listeners = new Set<BufferEventCallback>()

  constructor(sessionId: string, opts: SessionStreamBufferOptions = {}) {
    this.sessionId = sessionId
    this.keepRecentTurns = opts.keepRecentTurns ?? getKeepRecentTurns()
  }

  get firstAvailableSeq(): number {
    return this._firstAvailableSeq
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
    const sequenced: SequencedEvent = {
      seq,
      sessionId: this.sessionId,
      timestamp: Date.now(),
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

    if (isResultEvent(event)) {
      this.resultSeqs.push(seq)
      this.maybeTruncate()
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

  /**
   * 获取 lastSeq 之后的事件（seq > lastSeq）。
   * 若客户端请求的下一条 seq (lastSeq+1) 已被截断丢弃，返回 buffer 中现存的事件，
   * 客户端可通过对比 firstAvailableSeq 判断是否有 gap。
   */
  getAfterSeq(lastSeq: number): SequencedEvent[] {
    return this.events.filter((e) => e.seq > lastSeq)
  }

  /** 根据 SDK message uuid 查找最后一条匹配的 seq；找不到返回 -1 */
  findSeqByUUID(uuid: string): number {
    return this.uuidToSeq.get(uuid) ?? -1
  }

  markCompleted(): void {
    this.completed = true
  }

  // ─── 内部：按 turn 边界截断 ─────────────────────────────────────────
  private maybeTruncate(): void {
    while (this.resultSeqs.length > this.keepRecentTurns) {
      const dropUpTo = this.resultSeqs.shift()!
      // 清理被截断事件的 UUID 索引
      for (const e of this.events) {
        if (e.seq > dropUpTo) break
        if (e.event.kind === 'sdk') {
          const data = e.event.data as Record<string, unknown>
          if (data.uuid) this.uuidToSeq.delete(data.uuid as string)
        }
      }
      this.events = this.events.filter((e) => e.seq > dropUpTo)
      this._firstAvailableSeq = dropUpTo + 1
    }
  }
}

function isResultEvent(event: BufferEvent): boolean {
  if (event.kind !== 'sdk') return false
  const data = event.data as { type?: string }
  return data.type === 'result'
}

// ─── SessionStreamBufferManager ────────────────────────────────────────

export interface SessionStreamBufferManagerOptions {
  /** 传递给每个新创建的 buffer */
  keepRecentTurns?: number
}

export class SessionStreamBufferManager {
  private buffers = new Map<string, SessionStreamBuffer>()
  private readonly defaultOpts: SessionStreamBufferOptions

  constructor(opts: SessionStreamBufferManagerOptions = {}) {
    this.defaultOpts = {
      keepRecentTurns: opts.keepRecentTurns,
    }
  }

  create(sessionId: string): SessionStreamBuffer {
    const buffer = new SessionStreamBuffer(sessionId, this.defaultOpts)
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
