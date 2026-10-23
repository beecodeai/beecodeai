/** Pi RPC 子进程到统一 Runtime session 合同的适配。 */

import type { SDKMessage } from '@anthropic-ai/claude-agent-sdk'
import type {
  InterruptOutcome,
  IRuntimeSession,
  PromptResult,
  RuntimeContextUsageResult,
  RuntimeInput,
  RuntimeOutput,
} from '../interface'
import { inputConsumedOutput, turnStartedOutput } from '../shared/turn-started'
import { type RuntimeMessage, toSDKMessage } from '../types'
import { type PiEvent, type PiTurnEndEvent, piEventToRuntimeMessages } from './converter'
import type { PiRpcClient } from './rpc-client'

// ─── 队列条目 ────────────────────────────────────────────────────────

interface QueueEntry {
  output: RuntimeOutput
}

/** `get_session_stats` 中本适配消费的字段（pi 0.85.x 实测）。 */
interface PiSessionStats {
  contextUsage?: {
    tokens?: number | null
    contextWindow?: number
    percent?: number | null
  }
}

/** 小于 daemon contextUsage 的 5s 操作上限，避免 RPC 悬挂拖到 OutcomeUnknown。 */
const PI_CONTEXT_USAGE_TIMEOUT_MS = 3_000

// ─── raw 累计快照压缩（只压 content 文本载荷）──────────────────────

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
 * 对 message_update 事件压缩累计快照；其他事件原样返回。
 *
 * RPC 模式下 pi 的 toJsonEvent 已裁剪 message_update 的完整累计消息（只留 delta 与
 * usage），体积天然有界；此压缩仅在事件仍携带 partial/message 载荷时生效
 * （兼容 pi 版本差异），保留 block 结构，压缩文本载荷，避免 O(n²) 存储。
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
  private readonly client: PiRpcClient
  private outQueue: QueueEntry[] = []
  private pullWaiter: ((r: IteratorResult<RuntimeOutput>) => void) | null = null
  private queueClosed = false
  private _status: 'idle' | 'turn-running' | 'closing' | 'dead' = 'idle'
  private _closing = false
  private deathError: unknown | null = null
  private disposed = false
  private latestTurnEnd: PiTurnEndEvent['message'] | undefined
  private interruptRequested = false
  /**
   * RPC 模式恢复会话时，pi 会在启动阶段把历史消息重放为事件流；这些事实已在
   * Message Store 中，重放记录会产生重复。首次 prompt 前丢弃全部事件。
   */
  private recording = false

  constructor(sessionId: number, client: PiRpcClient, runtimeSessionId: string) {
    this.sessionId = sessionId
    this.runtimeSessionId = runtimeSessionId
    this.client = client
  }

  // ─── RPC 桥接（由 worker-adapter 注入 client 回调） ─────────────

  /** stdout 事件入口：进转换管线，raw 忠实记录。 */
  handleRpcEvent(event: PiEvent): void {
    if (!this.recording) return
    this.handlePiEvent(event)
  }

  /** 进程退出（非 close() 主动触发）：session 死亡，队列以错误收尾。 */
  handleRpcExit(info: { code: number | null; signal: string | null; stderrTail: string }): void {
    const tail = info.stderrTail.trim()
    this.markDead(
      `pi rpc process exited (code=${info.code} signal=${info.signal})${
        tail ? ` stderr: ${tail.slice(-800)}` : ''
      }`,
    )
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
        this.recording = true
        this._status = 'turn-running'
        void this.client
          .request({ type: 'prompt', message: input.text })
          .catch((error: unknown) => this.markDead(error))
        this.pushOutput(turnStartedOutput())
        this.pushOutput(inputConsumedOutput(input.inputId))
        return { disposition: 'accepted' }
      }
      await this.client.request({ type: 'steer', message: input.text })
      this.pushOutput(inputConsumedOutput(input.inputId))
      return { disposition: 'accepted' }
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

  async interrupt(): Promise<InterruptOutcome> {
    if (this._status === 'turn-running') this.interruptRequested = true
    try {
      await Promise.race([
        this.client.request({ type: 'abort' }),
        new Promise((r) => setTimeout(r, 3000)),
      ])
    } catch {
      // best-effort
    }
    return { settled: true }
  }

  // ─── IRuntimeSession: getContextUsage() ─────────────────────────

  /**
   * 直接消费 pi 官方 RPC `get_session_stats` 的 `contextUsage` 字段
   * （{tokens, contextWindow, percent}），不自算、不新增协议。
   * compact 后尚无新 usage 时 pi 返回 tokens/percent 为 null，按 no_data 处理。
   */
  async getContextUsage(): Promise<RuntimeContextUsageResult> {
    let stats: PiSessionStats | undefined
    try {
      stats = (await this.client.request(
        { type: 'get_session_stats' },
        PI_CONTEXT_USAGE_TIMEOUT_MS,
      )) as PiSessionStats
    } catch {
      return {
        status: 'unavailable',
        reason: 'no_data',
        message: 'Pi get_session_stats 调用失败。',
      }
    }
    const usage = stats?.contextUsage
    if (
      !usage ||
      typeof usage.contextWindow !== 'number' ||
      usage.contextWindow <= 0 ||
      typeof usage.tokens !== 'number'
    ) {
      return {
        status: 'unavailable',
        reason: 'no_data',
        message: 'Pi 尚未报告有效的上下文窗口用量。',
      }
    }
    return {
      status: 'available',
      level: 'basic',
      usage: {
        totalTokens: usage.tokens,
        maxTokens: usage.contextWindow,
        percentage:
          typeof usage.percent === 'number'
            ? usage.percent
            : (usage.tokens / usage.contextWindow) * 100,
        source: 'pi.get_session_stats.contextUsage',
      },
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
    void this.client.close().catch(() => undefined)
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
