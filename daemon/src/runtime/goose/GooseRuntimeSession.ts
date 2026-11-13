/**
 * GooseRuntimeSession — IRuntimeSession 的 Goose ACP 实现
 *
 * 临时桥接：内部 InputInbox 接收 prompt() push →
 * 现有 per-turn 逻辑继续从 queue drain。
 * ACP 协议不支持 steer，完整实现见 #185 讨论的缓冲降级方案。
 */

import type { ChildProcess } from 'node:child_process'
import type { ClientSideConnection } from '@agentclientprotocol/sdk'
import type { SDKMessage, SDKUserMessage } from '@anthropic-ai/claude-agent-sdk'
import type { RawContentType } from '../../session/message-store/types'
import type {
  InterruptOutcome,
  IRuntimeSession,
  PromptResult,
  RuntimeContextUsageResult,
  RuntimeInput,
} from '../interface'
import { InputInbox, type QueuedInput } from '../shared/input-inbox'
import { inputConsumedOutput, turnStartedOutput } from '../shared/turn-started'
import { toSDKMessage } from '../types'
import { ChunkAggregator } from './chunk-aggregator'
import type { SessionUpdateHandler } from './client-connection'
import {
  GOOSE_INTERRUPT_SETTLE_TIMEOUT_MS,
  GOOSE_PROCESS_SIGNAL_GRACE_MS,
  GooseRequestTimeoutError,
  terminateGooseProcess,
  withGooseTimeout,
} from './process-cleanup'

export interface GooseSessionInit {
  sessionId: number
  runtimeSessionId: string
  extSessionId: string
  conn: ClientSideConnection
  proc: ChildProcess
  onUpdate(handler: SessionUpdateHandler): void
}

interface ActiveTurn {
  interruptRequested: boolean
  /**
   * 第二次中断（重复点击，或 Session close 时的收口）不再等 provider 确认：
   * 直接结束本轮，让 close 能正常收口。
   */
  finalizeRequested: boolean
  settled: Promise<void>
  resolveSettled(): void
}

export class GooseRuntimeSession implements IRuntimeSession {
  readonly sessionId: number
  readonly runtimeSessionId: string
  readonly extSessionId: string
  private readonly conn: ClientSideConnection
  private readonly proc: ChildProcess
  private readonly onUpdateConnection: (handler: SessionUpdateHandler) => void
  readonly #inputQueue = new InputInbox<QueuedInput<SDKUserMessage>>()

  private _status: 'idle' | 'turn-running' | 'closing' | 'dead' = 'idle'
  private activeTurn: ActiveTurn | null = null
  private closeRequested = false
  private closePromise: Promise<void> | undefined
  private cleanupPromise: Promise<void> | undefined
  /** ACP usage_update 的最近一次 used/size；getContextUsage 按有效窗口报百分比。 */
  private lastContextUsage: { used: number; size: number } | null = null

  constructor(init: GooseSessionInit) {
    this.sessionId = init.sessionId
    this.runtimeSessionId = init.runtimeSessionId
    this.extSessionId = init.extSessionId
    this.conn = init.conn
    this.proc = init.proc

    this.onUpdateConnection = init.onUpdate
  }

  async prompt(input: RuntimeInput): Promise<PromptResult> {
    if (this._status === 'closing') return { disposition: 'dropped', reason: 'session-closing' }
    if (this._status === 'dead') return { disposition: 'dropped', reason: 'session-dead' }
    const accepted = await this.#inputQueue.push({
      inputId: input.inputId,
      message: {
        type: 'user',
        message: { role: 'user', content: input.text },
        parent_tool_use_id: null,
      } as unknown as SDKUserMessage,
    })
    if (!accepted) {
      return {
        disposition: 'dropped',
        reason: this.currentDropReason(),
      }
    }
    // 输入只是入队；真正开始 turn 的位置在 messages() 取队处，那里产 TurnStarted + InputConsumed。
    return { disposition: 'accepted' }
  }

  async *messages(): AsyncGenerator<import('../interface').RuntimeOutput> {
    let shutdownResolve: (() => void) | null = null
    const shutdownPromise = new Promise<void>((resolve) => {
      shutdownResolve = resolve
    })

    const onProcError = (): void => {
      if (this._status !== 'dead') {
        this._status = 'dead'
        shutdownResolve?.()
      }
    }
    this.proc.on('exit', onProcError)
    this.proc.on('error', onProcError)
    this.conn.signal.addEventListener('abort', onProcError)

    try {
      while (this._status !== 'dead') {
        const { value: userMsg, done } = await Promise.race([
          this.#inputQueue[Symbol.asyncIterator]().next(),
          shutdownPromise.then((): { value: undefined; done: true } => ({
            value: undefined,
            done: true,
          })),
        ])
        if (done) break
        if (!userMsg) continue

        const text = extractTextContent(userMsg.message)
        if (!text) continue

        this._status = 'turn-running'
        yield turnStartedOutput()
        yield inputConsumedOutput(userMsg.inputId)
        let resolveSettled!: () => void
        const activeTurn: ActiveTurn = {
          interruptRequested: false,
          finalizeRequested: false,
          settled: new Promise<void>((resolve) => {
            resolveSettled = resolve
          }),
          resolveSettled: () => resolveSettled(),
        }
        this.activeTurn = activeTurn
        type PendingItem = { msg: SDKMessage; raw?: unknown; rawContentType?: RawContentType }

        const pendingMessages: PendingItem[] = []
        let turnCompleted = false
        let usage: unknown
        const aggregator = new ChunkAggregator()

        const handleUpdate: SessionUpdateHandler = (update) => {
          aggregator.put(update)
          if ((update as Record<string, unknown>).sessionUpdate === 'usage_update') {
            const u = update as Record<string, unknown>
            if (u.used !== undefined || u.size !== undefined) {
              usage = { inputTokens: u.used, total: u.size }
              const used = Number(u.used)
              const size = Number(u.size)
              if (Number.isFinite(used) && Number.isFinite(size) && size > 0) {
                this.lastContextUsage = { used, size }
              }
            }
          }
        }
        this.onUpdateConnection(handleUpdate)

        this.conn
          .prompt({ sessionId: this.extSessionId, prompt: [{ type: 'text', text }] })
          .then((result) => {
            if (activeTurn.finalizeRequested) return
            const flushed = aggregator.flushAndDrain()
            for (const out of flushed.outputs) {
              pendingMessages.push({
                msg: out.msg,
                raw: out.raw,
                rawContentType: out.rawContentType,
              })
            }
            const stopReason = (result as Record<string, unknown>).stopReason as string | undefined
            if (stopReason === 'cancelled' || activeTurn.interruptRequested) {
              pendingMessages.push({
                msg: toSDKMessage({ type: 'interrupted' }),
                rawContentType: 'sdk_message',
              })
            } else if (stopReason === 'end_turn' || stopReason === 'max_turn_requests') {
              pendingMessages.push({
                msg: toSDKMessage({
                  type: 'result',
                  status: 'success',
                  text: 'Turn completed',
                  usage,
                }),
                rawContentType: 'sdk_message',
              })
            } else {
              pendingMessages.push({
                msg: toSDKMessage({
                  type: 'result',
                  status: 'error',
                  text: stopReason ?? 'unknown stop reason',
                  usage,
                }),
                rawContentType: 'error',
              })
            }
            turnCompleted = true
          })
          .catch((err) => {
            if (activeTurn.finalizeRequested) return
            const flushed = aggregator.flushAndDrain()
            for (const out of flushed.outputs) {
              pendingMessages.push({
                msg: out.msg,
                raw: out.raw,
                rawContentType: out.rawContentType,
              })
            }
            if (activeTurn.interruptRequested) {
              pendingMessages.push({
                msg: toSDKMessage({ type: 'interrupted' }),
                rawContentType: 'sdk_message',
              })
            } else {
              const msg = err instanceof Error ? err.message : String(err)
              pendingMessages.push({
                msg: toSDKMessage({ type: 'result', status: 'error', text: msg }),
                rawContentType: 'error',
              })
            }
            turnCompleted = true
          })
          .finally(() => activeTurn.resolveSettled())

        while (this._status === 'turn-running') {
          for (const batch of aggregator.takeReady()) {
            if (batch.isDelta) {
              const msg = toSDKMessage(batch.message)
              pendingMessages.push({
                raw: {
                  type: 'aggregated_text',
                  kind: batch.message.type,
                  messageId: batch.meta.messageId,
                  chunkCount: batch.meta.chunkCount,
                  reason: 'non_delta_flush',
                },
                msg,
                rawContentType: 'aggregated_text',
              })
            } else {
              // Non-delta: use original Goose ACP update as raw (carried in batch.raw)
              pendingMessages.push({
                msg: toSDKMessage(batch.message),
                raw: batch.raw,
                rawContentType: 'durable_event',
              })
            }
          }
          // Yield raw-only for each delta_chunk
          for (
            let chunk = aggregator.takeRawChunk();
            chunk !== null;
            chunk = aggregator.takeRawChunk()
          ) {
            yield {
              raw: chunk,
              normalized: [],
              rawContentType: rawOnlyContentType(chunk),
            }
          }
          while (pendingMessages.length > 0) {
            const item = pendingMessages.shift()!
            yield {
              raw: item.raw ?? item.msg,
              normalized: [item.msg],
              rawContentType: item.rawContentType ?? 'sdk_message',
            }
          }
          if (activeTurn.finalizeRequested && !turnCompleted) {
            // goose 只在 provider 下一个 chunk 到达时才真正 abort。预算内没有 chunk：
            // 先把已产出的内容收尾，再本地结束本轮（用户可见停止），并丢弃旧 run 的
            // 迟到输出；随后由调用方 close 整个 Session，进程销毁时原生请求随之释放。
            for (const out of aggregator.flushAndDrain().outputs) {
              pendingMessages.push({
                msg: out.msg,
                raw: out.raw,
                rawContentType: out.rawContentType,
              })
            }
            pendingMessages.push({
              msg: toSDKMessage({ type: 'interrupted' }),
              rawContentType: 'sdk_message',
            })
            turnCompleted = true
            this.onUpdateConnection(() => undefined)
          }
          if (turnCompleted) break
          await new Promise((resolve) => setTimeout(resolve, 20))
        }
        if (activeTurn.interruptRequested && !turnCompleted) {
          // Cleanup marks the session dead before Goose exits. Wait for ACP to
          // reject the in-flight prompt so its interrupted terminal is queued
          // before the consumer emits process_died and exits.
          try {
            await withGooseTimeout(
              activeTurn.settled,
              'interrupted session/prompt shutdown',
              GOOSE_INTERRUPT_SETTLE_TIMEOUT_MS,
            )
          } catch (error) {
            if (!(error instanceof GooseRequestTimeoutError)) throw error
          }
        }
        for (const out of aggregator.flushAndDrain().outputs) {
          yield { raw: out.raw, normalized: [out.msg], rawContentType: out.rawContentType }
        }
        while (pendingMessages.length > 0) {
          const item = pendingMessages.shift()!
          yield {
            raw: item.raw ?? item.msg,
            normalized: [item.msg],
            rawContentType: item.rawContentType ?? 'sdk_message',
          }
        }
        if (this._status === 'turn-running') {
          this._status = 'idle'
        }
        if (this.activeTurn === activeTurn) {
          this.activeTurn = null
        }
      }
      if (this._status === 'dead') {
        const terminatedMsg = toSDKMessage({ type: 'terminated', reason: 'process_died' })
        yield { raw: terminatedMsg, normalized: [terminatedMsg], rawContentType: 'error' }
        if (!this.closeRequested) {
          throw new Error('Goose ACP process terminated unexpectedly')
        }
      }
    } finally {
      this.proc.off('exit', onProcError)
      this.proc.off('error', onProcError)
      if (!this.closeRequested) await this._cleanup()
    }
  }

  async interrupt(): Promise<InterruptOutcome> {
    const activeTurn = this.activeTurn
    if (this._status !== 'turn-running' || !activeTurn) return { settled: true }
    if (activeTurn.interruptRequested) {
      // 第二次中断（重复点击，或 Session close 正在收口）：不再等 provider 确认，
      // 直接结束本轮，让 close 能正常收口。
      activeTurn.finalizeRequested = true
      return { settled: false }
    }
    activeTurn.interruptRequested = true
    try {
      await withGooseTimeout(this.conn.cancel({ sessionId: this.extSessionId }), 'session/cancel')
    } catch (error) {
      if (!(error instanceof GooseRequestTimeoutError)) throw error
      // 取消通知没能写出去：本轮无法在预算内收口，交给调用方正常结束 Session。
      return { settled: false }
    }

    // session/cancel is an ACP notification: successful completion only proves
    // the notification was written. Keep the turn active until the original
    // session/prompt settles so a continuation cannot overlap it.
    try {
      await withGooseTimeout(
        activeTurn.settled,
        'session/prompt cancellation',
        GOOSE_INTERRUPT_SETTLE_TIMEOUT_MS,
      )
    } catch (error) {
      if (!(error instanceof GooseRequestTimeoutError)) throw error
      // goose 只在下一个 provider chunk 到达时才真正 abort；预算内没有 chunk，
      // 说明本 Session 不能继续复用，交给调用方正常 close。
      return { settled: false }
    }
    return { settled: !activeTurn.finalizeRequested }
  }

  async getContextUsage(): Promise<RuntimeContextUsageResult> {
    const current = this.lastContextUsage
    if (!current) {
      return { status: 'unavailable', reason: 'no_data', message: 'Goose 尚未上报上下文用量。' }
    }
    const maxTokens = Math.min(current.size, 225_000)
    return {
      status: 'available',
      level: 'basic',
      usage: {
        totalTokens: current.used,
        maxTokens,
        rawMaxTokens: current.size,
        percentage: (current.used / maxTokens) * 100,
        source: 'goose.acp.usage_update',
      },
    }
  }

  async close(): Promise<void> {
    if (!this.closePromise) this.closePromise = this.performClose()
    return this.closePromise
  }

  private async performClose(): Promise<void> {
    if (this._status === 'dead') {
      await this._cleanup()
      return
    }
    this.closeRequested = true
    this._status = 'closing'
    this.#inputQueue.close()
    const errors: unknown[] = []
    try {
      await withGooseTimeout(
        this.conn.closeSession({ sessionId: this.extSessionId }),
        'session/close',
      )
    } catch (error) {
      errors.push(error)
    }
    try {
      await this._cleanup()
    } catch (error) {
      if (error instanceof AggregateError) errors.push(...error.errors)
      else errors.push(error)
    }
    if (errors.length === 1) throw errors[0]
    if (errors.length > 1) throw new AggregateError(errors, 'Goose session close failed')
  }

  private _cleanup(): Promise<void> {
    if (!this.cleanupPromise) this.cleanupPromise = this.performCleanup()
    return this.cleanupPromise
  }

  private async performCleanup(): Promise<void> {
    this._status = 'dead'
    this.#inputQueue.close()
    await terminateGooseProcess(this.proc, GOOSE_PROCESS_SIGNAL_GRACE_MS)
  }

  private currentDropReason(): 'session-closing' | 'session-dead' {
    return this._status === 'dead' ? 'session-dead' : 'session-closing'
  }
}

function rawOnlyContentType(update: Record<string, unknown>): 'delta_chunk' | 'durable_event' {
  const sessionUpdate = update.sessionUpdate
  return typeof sessionUpdate === 'string' && sessionUpdate.endsWith('_chunk')
    ? 'delta_chunk'
    : 'durable_event'
}

function extractTextContent(msg: SDKUserMessage): string {
  const content = (msg as unknown as Record<string, unknown>)?.message
  if (!content) return ''
  const msgContent = (content as Record<string, unknown>)?.content
  if (typeof msgContent === 'string') return msgContent
  if (!Array.isArray(msgContent)) return ''
  const parts: string[] = []
  for (const block of msgContent) {
    if (block && typeof block === 'object' && 'type' in block) {
      if (block.type === 'text' && 'text' in block) {
        parts.push(block.text as string)
      }
    }
  }
  return parts.join('\n')
}
