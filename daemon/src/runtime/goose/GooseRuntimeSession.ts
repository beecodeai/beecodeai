/**
 * GooseRuntimeSession — IRuntimeSession 的 Goose ACP 实现
 *
 * 适配模式：push-to-pull 桥接
 *   ACP session/update (push) → pendingMessages 队列 → messages() yield (pull)
 *
 * 每个 turn:
 *   register onUpdate handler → session/prompt → 消费 pending → yield
 *
 * Chunk 聚合：
 *   Goose 逐 token 发 agent_message_chunk，每个 chunk 文本很短。
 *   session 层缓冲累积 text/thinking chunk，非同类事件或 turn 结束时 flush。
 *   避免前端收到逐字独立 message（726 字 ≠ 726 条 message）。
 *
 * System prompt：
 *   ACP 无标准 system role，通过 resource ContentBlock 作为嵌入式上下文传入
 *   （Goose promptCapabilities.embeddedContext: true）。
 */

import type { ChildProcess } from 'node:child_process'
import type { ClientSideConnection } from '@agentclientprotocol/sdk'
import type { SDKMessage, SDKUserMessage } from '@anthropic-ai/claude-agent-sdk'
import type { IRuntimeSession } from '../interface'
import { toSDKMessage } from '../types'
import type { SessionUpdateHandler } from './client-connection'
import { convertSessionUpdate } from './converter'

/** 初始化参数 */
export interface GooseSessionInit {
  sessionId: string
  extSessionId: string
  conn: ClientSideConnection
  proc: ChildProcess
  input: AsyncIterable<SDKUserMessage>
  onUpdate(handler: SessionUpdateHandler): void
  systemPrompt?: string
}

/** 缓冲的 chunk 类型 */
type ChunkBuffer = { kind: 'text'; text: string } | { kind: 'thinking'; text: string } | null

export class GooseRuntimeSession implements IRuntimeSession {
  readonly sessionId: string
  readonly extSessionId: string
  private readonly conn: ClientSideConnection
  private readonly proc: ChildProcess
  private readonly input: AsyncIterable<SDKUserMessage>
  private readonly onUpdateConnection: (handler: SessionUpdateHandler) => void
  private readonly systemPrompt?: string

  private _status: 'idle' | 'turn-running' | 'closing' | 'dead' = 'idle'
  private _interrupted = false
  private _firstTurn = true

  constructor(init: GooseSessionInit) {
    this.sessionId = init.sessionId
    this.extSessionId = init.extSessionId
    this.conn = init.conn
    this.proc = init.proc
    this.input = init.input
    this.onUpdateConnection = init.onUpdate
    this.systemPrompt = init.systemPrompt
  }

  // ─── IRuntimeSession 方法 ────────────────────────────────────────────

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

        // 构建 prompt content blocks
        const promptBlocks: Record<string, unknown>[] = []

        // 首轮注入系统提示词作为 embedded context resource
        if (this._firstTurn && this.systemPrompt) {
          promptBlocks.push({
            type: 'resource',
            resource: {
              uri: 'beecodeai://system-prompt',
              text: this.systemPrompt,
              mimeType: 'text/plain',
            },
          })
          this._firstTurn = false
        }

        promptBlocks.push({ type: 'text', text })

        const pendingMessages: SDKMessage[] = []
        let turnCompleted = false
        let usage: unknown

        // chunk 缓冲：聚合同类 chunk，避免逐字独立 message
        let chunkBuffer: ChunkBuffer = null

        const flushBuffer = (): void => {
          if (!chunkBuffer) return
          pendingMessages.push(
            toSDKMessage({
              type: chunkBuffer.kind === 'thinking' ? 'thinking' : 'text',
              content: chunkBuffer.text,
            }),
          )
          chunkBuffer = null
        }

        const handleUpdate: SessionUpdateHandler = (update) => {
          const sessionUpdate = update.sessionUpdate as string | undefined

          switch (sessionUpdate) {
            case 'agent_message_chunk': {
              const content = update.content as Record<string, unknown> | undefined
              if (content?.type === 'text' && typeof content.text === 'string') {
                if (chunkBuffer && chunkBuffer.kind === 'text') {
                  // 同类型累积
                  chunkBuffer = { kind: 'text', text: chunkBuffer.text + content.text }
                } else {
                  // 不同类型先 flush 再开始新缓冲
                  flushBuffer()
                  chunkBuffer = { kind: 'text', text: content.text }
                }
              }
              break
            }
            case 'agent_thought_chunk': {
              const content = update.content as Record<string, unknown> | undefined
              if (content?.type === 'text' && typeof content.text === 'string') {
                if (chunkBuffer && chunkBuffer.kind === 'thinking') {
                  chunkBuffer = { kind: 'thinking', text: chunkBuffer.text + content.text }
                } else {
                  flushBuffer()
                  chunkBuffer = { kind: 'thinking', text: content.text }
                }
              }
              break
            }
            case 'tool_call':
            case 'tool_call_update':
            case 'plan':
            case 'user_message_chunk':
              // 非 text/thinking 事件：先 flush 缓冲，再产出事件本身
              flushBuffer()
              for (const rm of convertSessionUpdate(update)) {
                pendingMessages.push(toSDKMessage(rm))
              }
              break
            default:
              break
          }

          if (sessionUpdate === 'usage_update') {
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
            // biome-ignore lint/suspicious/noExplicitAny: ACP accepts resource blocks beyond strict TS union
            prompt: promptBlocks as any,
          })
          .then((result) => {
            // turn 结束：flush 缓冲
            flushBuffer()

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
            flushBuffer()
            const msg = err instanceof Error ? err.message : String(err)
            pendingMessages.push(toSDKMessage({ type: 'result', status: 'error', text: msg }))
            turnCompleted = true
          })

        while (this._status === 'turn-running') {
          while (pendingMessages.length > 0) {
            yield pendingMessages.shift()!
          }
          if (turnCompleted) break
          if (this._interrupted) {
            this._interrupted = false
          }
          await new Promise((resolve) => setTimeout(resolve, 20))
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
    try {
      this.proc.kill()
    } catch {
      // ignore
    }
  }
}

// ─── helpers ─────────────────────────────────────────────────────────────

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
