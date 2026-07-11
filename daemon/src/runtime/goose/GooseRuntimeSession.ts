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
import type { IRuntimeSession, PromptResult, RuntimeInput } from '../interface'
import { InputInbox } from '../shared/input-inbox'
import { toSDKMessage } from '../types'
import { ChunkAggregator } from './chunk-aggregator'
import type { SessionUpdateHandler } from './client-connection'
import type { TerminalManager } from './terminal-manager'

export interface GooseSessionInit {
  sessionId: string
  extSessionId: string
  conn: ClientSideConnection
  proc: ChildProcess
  terminalManager: TerminalManager
  onUpdate(handler: SessionUpdateHandler): void
}

export class GooseRuntimeSession implements IRuntimeSession {
  readonly sessionId: string
  readonly extSessionId: string
  private readonly conn: ClientSideConnection
  private readonly proc: ChildProcess
  private readonly terminalManager: TerminalManager
  private readonly onUpdateConnection: (handler: SessionUpdateHandler) => void
  readonly #inputQueue = new InputInbox<SDKUserMessage>()

  private _status: 'idle' | 'turn-running' | 'closing' | 'dead' = 'idle'
  private _interrupted = false

  constructor(init: GooseSessionInit) {
    this.sessionId = init.sessionId
    this.extSessionId = init.extSessionId
    this.conn = init.conn
    this.proc = init.proc
    this.terminalManager = init.terminalManager

    this.onUpdateConnection = init.onUpdate
  }

  async prompt(input: RuntimeInput): Promise<PromptResult> {
    await this.#inputQueue.push({
      type: 'user',
      message: { role: 'user', content: input.text },
      parent_tool_use_id: null,
    } as unknown as SDKUserMessage)
    return { disposition: 'started-turn' }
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

        const text = extractTextContent(userMsg)
        if (!text) continue

        this._status = 'turn-running'
        type PendingItem =
          | { kind: 'sdk'; msg: SDKMessage; raw?: unknown }
          | { kind: 'aggregated'; payload: { raw: unknown; normalized: [SDKMessage] } }

        const pendingMessages: PendingItem[] = []
        let turnCompleted = false
        let usage: unknown
        const aggregator = new ChunkAggregator()

        const handleUpdate: SessionUpdateHandler = (update) => {
          aggregator.put(update)
          if ((update as Record<string, unknown>).sessionUpdate === 'usage_update') {
            const u = update as Record<string, unknown>
            if (u.used !== undefined || u.size !== undefined) {
              usage = { input_tokens: u.used, total: u.size }
            }
          }
        }
        this.onUpdateConnection(handleUpdate)

        this.conn
          .prompt({ sessionId: this.extSessionId, prompt: [{ type: 'text', text }] })
          .then((result) => {
            const flushed = aggregator.flushAndDrain()
            if (flushed.aggregated) {
              pendingMessages.push({
                kind: 'aggregated',
                payload: flushed.aggregated,
              })
            }
            for (const extra of flushed.extras) {
              pendingMessages.push({ kind: 'sdk', msg: extra })
            }
            const stopReason = (result as Record<string, unknown>).stopReason as string | undefined
            if (stopReason === 'cancelled') {
              pendingMessages.push({
                kind: 'sdk',
                msg: toSDKMessage({ type: 'interrupted' }),
              })
            } else if (stopReason === 'end_turn' || stopReason === 'max_turn_requests') {
              pendingMessages.push({
                kind: 'sdk',
                msg: toSDKMessage({
                  type: 'result',
                  status: 'success',
                  text: 'Turn completed',
                  usage,
                }),
              })
            } else {
              pendingMessages.push({
                kind: 'sdk',
                msg: toSDKMessage({
                  type: 'result',
                  status: 'error',
                  text: stopReason ?? 'unknown stop reason',
                  usage,
                }),
              })
            }
            turnCompleted = true
          })
          .catch((err) => {
            const flushed = aggregator.flushAndDrain()
            if (flushed.aggregated) {
              pendingMessages.push({
                kind: 'aggregated',
                payload: flushed.aggregated,
              })
            }
            for (const extra of flushed.extras) {
              pendingMessages.push({ kind: 'sdk', msg: extra })
            }
            const msg = err instanceof Error ? err.message : String(err)
            pendingMessages.push({
              kind: 'sdk',
              msg: toSDKMessage({ type: 'result', status: 'error', text: msg }),
            })
            turnCompleted = true
          })

        while (this._status === 'turn-running') {
          const ready = aggregator.takeReady()
          // Raw non-delta events to use as raw facts
          const nonDeltaRaws = aggregator.takeNonDeltaRaws()
          let rawIdx = 0
          for (const batch of ready) {
            if (batch.message.type === 'text' || batch.message.type === 'thinking') {
              const msg = toSDKMessage(batch.message)
              pendingMessages.push({
                kind: 'aggregated',
                payload: {
                  raw: {
                    type: 'aggregated_text',
                    kind: batch.message.type,
                    messageId: batch.meta.messageId,
                    chunkCount: batch.meta.chunkCount,
                    reason: 'non_delta_flush',
                  },
                  normalized: [msg],
                },
              })
            } else {
              // Non-delta: use original GooseSessionUpdate as raw
              const raw = rawIdx < nonDeltaRaws.length ? nonDeltaRaws[rawIdx++] : batch.message
              pendingMessages.push({ kind: 'sdk', msg: toSDKMessage(batch.message), raw })
            }
          }
          // Yield raw-only for each delta_chunk
          for (
            let chunk = aggregator.takeRawChunk();
            chunk !== null;
            chunk = aggregator.takeRawChunk()
          ) {
            yield { raw: chunk, normalized: [] }
          }
          while (pendingMessages.length > 0) {
            const item = pendingMessages.shift()!
            if (item.kind === 'aggregated') {
              yield item.payload
            } else {
              yield { raw: item.raw ?? item.msg, normalized: [item.msg] }
            }
          }
          if (turnCompleted) break
          if (this._interrupted) {
            this._interrupted = false
          }
          await new Promise((resolve) => setTimeout(resolve, 20))
        }
        const flushed = aggregator.flushAndDrain()
        if (flushed.aggregated) {
          yield flushed.aggregated
        }
        for (const extra of flushed.extras) {
          yield { raw: extra, normalized: [extra] }
        }
        while (pendingMessages.length > 0) {
          const item = pendingMessages.shift()!
          if (item.kind === 'aggregated') {
            yield item.payload
          } else {
            yield { raw: item.msg, normalized: [item.msg] }
          }
        }
        if (this._status === 'turn-running') {
          this._status = 'idle'
        }
      }
      if (this._status === 'dead') {
        const terminatedMsg = toSDKMessage({ type: 'terminated', reason: 'process_died' })
        yield { raw: terminatedMsg, normalized: [terminatedMsg] }
      }
    } finally {
      this.proc.off('exit', onProcError)
      this.proc.off('error', onProcError)
      this._cleanup()
    }
  }

  async interrupt(): Promise<void> {
    if (this._status !== 'turn-running') return
    this._interrupted = true
    this.conn.cancel({ sessionId: this.extSessionId })
  }

  async close(): Promise<void> {
    if (this._status === 'dead') return
    this._status = 'closing'
    this.#inputQueue.close()
    try {
      await this.conn.closeSession({ sessionId: this.extSessionId })
    } catch {
      /* ignore */
    }
    this._cleanup()
  }

  private _cleanup(): void {
    if (this._status === 'dead') return
    this._status = 'dead'
    this.#inputQueue.close()
    void this.terminalManager.shutdown()
    try {
      this.proc.kill()
    } catch {
      /* ignore */
    }
  }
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
