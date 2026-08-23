/** Pi AgentSession 到统一 Runtime session 合同的适配。 */

import type { SDKMessage } from '@anthropic-ai/claude-agent-sdk'
import type { IRuntimeSession, PromptResult, RuntimeInput, RuntimeOutput } from '../interface'
import { type RuntimeMessage, toSDKMessage } from '../types'
import { type PiEvent, type PiTurnEndEvent, piEventToRuntimeMessages } from './converter'

interface PiAgentSession {
  subscribe(listener: (event: unknown) => void): () => void
  prompt(message: string): Promise<void>
  steer(message: string): Promise<void>
  abort(): Promise<void>
  dispose(): void
}

// ─── 队列条目 ────────────────────────────────────────────────────────

interface QueueEntry {
  output: RuntimeOutput
}

// ─── raw 累计快照压缩（方案 B：只压 content 文本载荷）──────────────

/**
 * 把一个膨胀字段的值替换为字符数观测串。
 */
function compactCumulativeSnapshot(value: unknown): string {
  let chars = 0
  try {
    const json = JSON.stringify(value)
    if (typeof json === 'string') chars = json.length
  } catch {
    // 序列化失败（含循环等）时按 0 计，不抛异常
  }
  return `<compacted ${chars} chars>`
}

/**
 * 压缩单个 content block 的文本载荷字段（thinking / text / arguments）为字符数观测串。
 * block 结构（type / id / name / thinkingSignature 等）原样保留。
 */
function compactContentBlock(block: unknown): unknown {
  if (block === null || typeof block !== 'object') return block
  const b = block as Record<string, unknown>
  const result: Record<string, unknown> = { ...b }
  if (b.type === 'thinking' && b.thinking !== undefined) {
    result.thinking = compactCumulativeSnapshot(b.thinking)
  } else if (b.type === 'text' && b.text !== undefined) {
    result.text = compactCumulativeSnapshot(b.text)
  } else if (b.type === 'toolCall' && b.arguments !== undefined) {
    result.arguments = compactCumulativeSnapshot(b.arguments)
  }
  return result
}

/**
 * 压缩累计快照对象（AssistantMessage）的 content 数组里的文本载荷字段。
 * 对象的其他字段（role / api / provider / model / usage / stopReason / timestamp /
 * responseId）原样保留；content 数组结构（block 数量 / 类型 / 顺序）保留。
 */
function compactCumulativeMessage(message: unknown): unknown {
  if (message === null || typeof message !== 'object') return message
  const m = message as Record<string, unknown>
  if (!Array.isArray(m.content)) return message
  return { ...m, content: m.content.map(compactContentBlock) }
}

/**
 * 对 message_update 事件压缩累计快照（方案 B）；其他事件原样返回。
 *
 * Pi 的 message_update 每帧携带两份同源重复的完整累计 AssistantMessage
 * （顶层 message + assistantMessageEvent.partial），其 content[].thinking/text/arguments
 * 随 token 累积全文、逐帧重复存储 → O(n²)（实测 5min 会话 148 MiB）。
 *
 * 只压缩 message 与 partial 的 content[] 里每个 block 的文本载荷字段（thinking/text/
 * arguments），保留对象结构、block 结构（类型 / 数量 / 顺序）、toolCall.id/name、
 * thinkingSignature 等所有非膨胀字段。最终完整消息由 message_end 原样保留。
 */
function compactRawForStorage(event: PiEvent): PiEvent {
  if (event.type !== 'message_update') return event
  const source = event as Record<string, unknown>
  const result: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(source)) {
    if (key === 'message') {
      result.message = compactCumulativeMessage(value)
    } else if (key === 'assistantMessageEvent' && value !== null && typeof value === 'object') {
      const ame = value as Record<string, unknown>
      const ameResult: Record<string, unknown> = {}
      for (const [aKey, aValue] of Object.entries(ame)) {
        ameResult[aKey] = aKey === 'partial' ? compactCumulativeMessage(aValue) : aValue
      }
      result.assistantMessageEvent = ameResult
    } else {
      result[key] = value
    }
  }
  return result as PiEvent
}

// ─── PiRuntimeSession ────────────────────────────────────────────────

export class PiRuntimeSession implements IRuntimeSession {
  readonly sessionId: number
  readonly runtimeSessionId: string
  private readonly agentSession: PiAgentSession
  private outQueue: QueueEntry[] = []
  private pullWaiter: ((r: IteratorResult<RuntimeOutput>) => void) | null = null
  private queueClosed = false
  private _status: 'idle' | 'turn-running' | 'closing' | 'dead' = 'idle'
  private _closing = false
  private unsubscribe: (() => void) | null = null
  private deathError: unknown | null = null
  private disposed = false
  private latestTurnEnd: PiTurnEndEvent['message'] | undefined
  private interruptRequested = false

  constructor(sessionId: number, agentSession: PiAgentSession, runtimeSessionId: string) {
    this.sessionId = sessionId
    this.runtimeSessionId = runtimeSessionId
    this.agentSession = agentSession
    this.unsubscribe = this.agentSession.subscribe((event: unknown) => {
      this.handlePiEvent(event as PiEvent)
    })
  }

  // ─── IRuntimeSession: prompt() ──────────────────────────────────

  async prompt(input: RuntimeInput): Promise<PromptResult> {
    if (this._closing || this._status === 'dead') {
      const reason: 'session-closing' | 'session-dead' =
        this._status === 'dead' ? 'session-dead' : 'session-closing'
      return { disposition: 'dropped', reason }
    }

    const wasIdle = this._status === 'idle'

    try {
      if (wasIdle) {
        this.latestTurnEnd = undefined
        this.interruptRequested = false
        this._status = 'turn-running'
        void this.agentSession.prompt(input.text).catch((error: unknown) => this.markDead(error))
        return { disposition: 'started-turn' }
      }
      await this.agentSession.steer(input.text)
      return { disposition: 'steered-turn' }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err)
      this.markDead(message)
      return { disposition: 'failed', reason: message }
    }
  }

  // ─── IRuntimeSession: messages() ────────────────────────────────

  async *messages(): AsyncGenerator<RuntimeOutput> {
    try {
      while (true) {
        if (this.outQueue.length > 0) {
          yield this.outQueue.shift()!.output
          continue
        }
        if (this.queueClosed) {
          if (this.deathError !== null) throw this.deathError
          return
        }
        const result = await new Promise<IteratorResult<RuntimeOutput>>((r) => {
          this.pullWaiter = r
        })
        if (result.done) {
          if (this.deathError !== null) throw this.deathError
          return
        }
        yield result.value
      }
    } finally {
      this.disposeSessionOnce()
      this.outQueue.length = 0
      this.closeQueue()
    }
  }

  // ─── IRuntimeSession: interrupt() ───────────────────────────────

  async interrupt(): Promise<void> {
    if (this._status === 'turn-running') this.interruptRequested = true
    try {
      await Promise.race([this.agentSession.abort(), new Promise((r) => setTimeout(r, 3000))])
    } catch {
      // best-effort
    }
  }

  // ─── IRuntimeSession: close() ────────────────────────────────────

  async close(): Promise<void> {
    if (this._closing) return
    this._closing = true
    if (this._status !== 'dead') this._status = 'closing'

    this.disposeSessionOnce()

    this._status = 'dead'
    this.closeQueue()
    console.log(`[pi:session] closed sessionId=${this.sessionId}`)
  }

  // ─── 内部：事件处理 ─────────────────────────────────────────────

  private handlePiEvent(event: PiEvent): void {
    try {
      let messages = piEventToRuntimeMessages(event)

      switch (event.type) {
        case 'turn_end':
          this.latestTurnEnd = (event as PiTurnEndEvent).message
          break
        case 'agent_settled':
          if (this._status === 'turn-running') {
            messages = [this.buildSettledMessage()]
            this._status = 'idle'
            this.latestTurnEnd = undefined
            this.interruptRequested = false
          }
          break
      }

      if (messages.length === 0) {
        // 即使不产 normalized，raw 也必须忠实记录，用于排查和审计。
        // message_update 的累计快照压缩为观测值，避免 O(n²) 存储。
        this.pushOutput({
          raw: compactRawForStorage(event),
          normalized: [],
          rawContentType: 'durable_event',
        })
        return
      }

      const normalized: SDKMessage[] = messages.map((m) => toSDKMessage(m))
      this.pushOutput({
        raw: compactRawForStorage(event),
        normalized,
        rawContentType: 'durable_event',
      })
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err)
      console.error(`[pi:session ${this.sessionId}] event error:`, message)
      this.pushOutput({
        raw: { source: 'pi-event-conversion', event, message },
        normalized: [],
        rawContentType: 'error',
      })
    }
  }

  private buildSettledMessage(): RuntimeMessage {
    if (this.interruptRequested) return { type: 'interrupted' }
    const turn = this.latestTurnEnd
    const isError = turn?.stopReason === 'error' || turn?.stopReason === 'aborted'
    return {
      type: 'result',
      status: isError ? 'error' : 'success',
      text: isError ? (turn?.errorMessage ?? 'Unknown error') : (turn?.stopReason ?? 'completed'),
      usage: turn?.usage,
    }
  }

  // ─── 内部：输出队列 ─────────────────────────────────────────────

  private pushOutput(output: RuntimeOutput): void {
    if (this.queueClosed) return
    if (this.pullWaiter) {
      const w = this.pullWaiter
      this.pullWaiter = null
      w({ value: output, done: false })
    } else {
      this.outQueue.push({ output })
    }
  }

  private closeQueue(): void {
    this.queueClosed = true
    this.pullWaiter?.({ value: undefined as never, done: true })
    this.pullWaiter = null
  }

  private disposeSessionOnce(): void {
    if (this.disposed) return
    this.disposed = true
    this.unsubscribe?.()
    this.unsubscribe = null
    try {
      this.agentSession.dispose()
    } catch {
      // best-effort cleanup
    }
  }

  private markDead(error?: unknown): void {
    if (this._status === 'dead') return
    this._status = 'dead'
    this.deathError =
      error instanceof Error
        ? error
        : new Error(error === undefined ? 'Pi runtime session died' : String(error))
    this.closeQueue()
    queueMicrotask(() => {
      this.disposeSessionOnce()
      console.error(`[pi:session ${this.sessionId}] marked dead: ${this.deathError}`)
    })
  }
}
