/**
 * GooseRuntimeSession — IRuntimeSession 的 Goose ACP 实现
 *
 * 适配模式：push-to-pull 桥接
 *   ACP session/update (push) → ChunkAggregator → pendingMessages → yield (pull)
 *
 * System prompt 通过 Goose 专用 ACP 扩展方法注入：
 *   _goose/unstable/session/system-prompt/set (Goose PR #9478, >= 1.41.0)
 *
 * Chunk 聚合：
 *   Goose 逐 token 发 agent_message_chunk，通过 ChunkAggregator
 *   按 _meta.goose.messageId 合并同一条消息，缺失时按连续类型兜底。
 */

import type { ChildProcess } from 'node:child_process'
import type { ClientSideConnection } from '@agentclientprotocol/sdk'
import type { SDKMessage, SDKUserMessage } from '@anthropic-ai/claude-agent-sdk'
import type { IRuntimeSession } from '../interface'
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
  input: AsyncIterable<SDKUserMessage>
  onUpdate(handler: SessionUpdateHandler): void
}

export class GooseRuntimeSession implements IRuntimeSession {
  readonly sessionId: string
  readonly extSessionId: string
  private readonly conn: ClientSideConnection
  private readonly proc: ChildProcess
  private readonly terminalManager: TerminalManager
  private readonly input: AsyncIterable<SDKUserMessage>
  private readonly onUpdateConnection: (handler: SessionUpdateHandler) => void

  private _status: 'idle' | 'turn-running' | 'closing' | 'dead' = 'idle'
  private _interrupted = false

  constructor(init: GooseSessionInit) {
    this.sessionId = init.sessionId
    this.extSessionId = init.extSessionId
    this.conn = init.conn
    this.proc = init.proc
    this.terminalManager = init.terminalManager
    this.input = init.input
    this.onUpdateConnection = init.onUpdate
  }

  async *messages(): AsyncGenerator<SDKMessage> {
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
      const iterator = this.input[Symbol.asyncIterator]()

      while (this._status !== 'dead') {
        const { value: userMsg, done } = await Promise.race([
          iterator.next(),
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

        const pendingMessages: SDKMessage[] = []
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
          .prompt({
            sessionId: this.extSessionId,
            prompt: [{ type: 'text', text }],
          })
          .then((result) => {
            // turn 结束 → flush 缓冲 + 取出全部 message
            for (const rm of aggregator.flushAndDrain()) {
              pendingMessages.push(toSDKMessage(rm))
            }

            const stopReason = (result as Record<string, unknown>).stopReason as string | undefined
            if (stopReason === 'cancelled') {
              pendingMessages.push(toSDKMessage({ type: 'interrupted' }))
            } else if (stopReason === 'end_turn' || stopReason === 'max_turn_requests') {
              pendingMessages.push(
                toSDKMessage({
                  type: 'result',
                  status: 'success',
                  text: 'Turn completed',
                  usage,
                }),
              )
            } else {
              const reason = stopReason ?? 'unknown stop reason'
              pendingMessages.push(
                toSDKMessage({
                  type: 'result',
                  status: 'error',
                  text: reason,
                  usage,
                }),
              )
            }
            turnCompleted = true
          })
          .catch((err) => {
            for (const rm of aggregator.flushAndDrain()) {
              pendingMessages.push(toSDKMessage(rm))
            }
            const msg = err instanceof Error ? err.message : String(err)
            pendingMessages.push(toSDKMessage({ type: 'result', status: 'error', text: msg }))
            turnCompleted = true
          })

        while (this._status === 'turn-running') {
          // 安全 drain：只取已完成的 output，不 flush 当前缓冲 → 不打碎 messageId 聚合
          for (const rm of aggregator.takeReady()) {
            pendingMessages.push(toSDKMessage(rm))
          }
          while (pendingMessages.length > 0) {
            yield pendingMessages.shift()!
          }
          if (turnCompleted) break
          if (this._interrupted) {
            this._interrupted = false
          }
          await new Promise((resolve) => setTimeout(resolve, 20))
        }

        // turn 结束后 flush 剩余缓冲
        for (const rm of aggregator.flushAndDrain()) {
          pendingMessages.push(toSDKMessage(rm))
        }
        while (pendingMessages.length > 0) {
          yield pendingMessages.shift()!
        }

        if (this._status === 'turn-running') {
          this._status = 'idle'
        }
      }

      if (this._status === 'dead') {
        yield toSDKMessage({ type: 'terminated', reason: 'process_died' })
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
    try {
      await this.conn.closeSession({ sessionId: this.extSessionId })
    } catch {
      // ignore
    }
    this._cleanup()
  }

  private _cleanup(): void {
    if (this._status === 'dead') return
    this._status = 'dead'
    void this.terminalManager.shutdown()
    try {
      this.proc.kill()
    } catch {
      // ignore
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
