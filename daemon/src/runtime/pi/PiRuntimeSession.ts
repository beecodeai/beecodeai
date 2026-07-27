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
        // 即使不产 normalized，raw 也必须忠实记录，用于排查和审计
        this.pushOutput({ raw: event, normalized: [], rawContentType: 'durable_event' })
        return
      }

      const normalized: SDKMessage[] = messages.map((m) => toSDKMessage(m))
      this.pushOutput({ raw: event, normalized, rawContentType: 'durable_event' })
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
