/**
 * PiRuntimeSession — IRuntimeSession 的 Pi RPC 实现
 *
 * 包装 Pi 官方 RpcClient，使用事件队列模式：
 * rpcClient.onEvent() → converter → RuntimeOutput → pushQueue
 * messages() 从队列拉取。
 *
 * reply-reminder 不做 Pi 独有实现——其他非 Claude runtime 也没有。
 */

import type { SDKMessage } from '@anthropic-ai/claude-agent-sdk'
import type { IRuntimeSession, PromptResult, RuntimeInput, RuntimeOutput } from '../interface'
import { toSDKMessage } from '../types'
import { type PiEvent, type PiModelInfo, piEventToRuntimeMessages } from './converter'
import type { ImageGuardExtension } from './hooks'
import { cleanupImageGuardExtension } from './hooks'

// ─── RpcClient 精简类型 ──────────────────────────────────────────────

interface PiRpcClient {
  process: {
    pid: number
    once?(
      event: 'exit',
      listener: (code: number | null, signal: NodeJS.Signals | null) => void,
    ): void
    once?(event: 'error', listener: (error: Error) => void): void
    off?(
      event: 'exit',
      listener: (code: number | null, signal: NodeJS.Signals | null) => void,
    ): void
    off?(event: 'error', listener: (error: Error) => void): void
  } | null
  onEvent(listener: (event: unknown) => void): () => void
  prompt(message: string): Promise<void>
  steer(message: string): Promise<void>
  abort(): Promise<void>
  stop(): Promise<void>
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
  readonly sessionId: string
  readonly runtimeSessionId: string
  readonly pid: number
  private readonly rpcClient: PiRpcClient
  private readonly modelInfo: PiModelInfo | undefined
  private readonly imageGuard: ImageGuardExtension | undefined
  private outQueue: QueueEntry[] = []
  private pullWaiter: ((r: IteratorResult<RuntimeOutput>) => void) | null = null
  private queueClosed = false
  private _status: 'idle' | 'turn-running' | 'closing' | 'dead' = 'idle'
  private _closing = false
  private unsubscribe: (() => void) | null = null
  private deathError: unknown | null = null
  private readonly onProcessExit = (code: number | null, signal: NodeJS.Signals | null): void => {
    if (this._closing) return
    this.markDead(
      new Error(
        `Pi CLI exited unexpectedly for session ${this.sessionId}: code=${code ?? 'null'} signal=${signal ?? 'null'}`,
      ),
    )
  }
  private readonly onProcessError = (error: Error): void => {
    if (this._closing) return
    this.markDead(
      new Error(`Pi CLI process error for session ${this.sessionId}: ${error.message}`, {
        cause: error,
      }),
    )
  }

  constructor(
    sessionId: string,
    rpcClient: PiRpcClient,
    pid: number,
    modelInfo?: PiModelInfo,
    imageGuard?: ImageGuardExtension,
    runtimeSessionId = sessionId,
  ) {
    this.sessionId = sessionId
    this.runtimeSessionId = runtimeSessionId
    this.rpcClient = rpcClient
    this.pid = pid
    this.modelInfo = modelInfo
    this.imageGuard = imageGuard

    this.unsubscribe = this.rpcClient.onEvent((event: unknown) => {
      this.handlePiEvent(event as PiEvent)
    })
    this.rpcClient.process?.once?.('exit', this.onProcessExit)
    this.rpcClient.process?.once?.('error', this.onProcessError)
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
        this._status = 'turn-running'
        await this.rpcClient.prompt(input.text)
        return { disposition: 'started-turn' }
      }
      await this.rpcClient.steer(input.text)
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
      this.unsubscribe?.()
      this.unsubscribe = null
      this.detachProcessListeners()
      this.outQueue.length = 0
      this.closeQueue()
      try {
        await this.rpcClient.stop()
      } catch {
        /* best-effort */
      }
    }
  }

  // ─── IRuntimeSession: interrupt() ───────────────────────────────

  async interrupt(): Promise<void> {
    try {
      await Promise.race([this.rpcClient.abort(), new Promise((r) => setTimeout(r, 3000))])
    } catch {
      // best-effort
    }
  }

  // ─── IRuntimeSession: close() ────────────────────────────────────

  async close(): Promise<void> {
    if (this._closing) return
    this._closing = true
    if (this._status !== 'dead') this._status = 'closing'

    try {
      this.unsubscribe?.()
      this.unsubscribe = null
      this.detachProcessListeners()
      await this.rpcClient.stop()
    } catch {
      // best-effort
    }

    this._status = 'dead'
    this.closeQueue()
    if (this.imageGuard) cleanupImageGuardExtension(this.imageGuard)
    console.log(`[pi:session] closed sessionId=${this.sessionId}, pid=${this.pid}`)
  }

  // ─── 内部：事件处理 ─────────────────────────────────────────────

  private handlePiEvent(event: PiEvent): void {
    try {
      const messages = piEventToRuntimeMessages(event, this.modelInfo)

      switch (event.type) {
        case 'turn_end':
          if (this._status === 'turn-running') this._status = 'idle'
          break
        case 'agent_settled':
          if (this._status === 'turn-running') this._status = 'idle'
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

  private markDead(error?: unknown): void {
    if (this._status === 'dead') return
    this._status = 'dead'
    this.deathError =
      error instanceof Error
        ? error
        : new Error(error === undefined ? 'Pi runtime session died' : String(error))
    this.closeQueue()
    queueMicrotask(() => {
      this.unsubscribe?.()
      this.unsubscribe = null
      this.detachProcessListeners()
      void this.rpcClient.stop().catch(() => {
        // best-effort after an unexpected CLI exit
      })
      console.error(`[pi:session ${this.sessionId}] marked dead: ${this.deathError}`)
    })
  }

  private detachProcessListeners(): void {
    this.rpcClient.process?.off?.('exit', this.onProcessExit)
    this.rpcClient.process?.off?.('error', this.onProcessError)
  }
}
