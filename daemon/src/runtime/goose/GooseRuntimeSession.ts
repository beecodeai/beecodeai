/**
 * GooseRuntimeSession — IRuntimeSession 的 Goose ACP 实现
 *
 * 适配模式：push-to-pull 桥接
 *   ACP session/update (push) → pendingMessages 队列 → messages() yield (pull)
 *
 * 每个 turn:
 *   register onUpdate handler → session/prompt → 消费 pending → yield
 *
 * 关键约束：
 * 1. session/prompt 是异步的 — 先注册回调，再发 prompt，回调通过 session/update 到达
 * 2. stopReason 'cancelled' → 映射为 interrupted，不是 error
 * 3. interrupt → session/cancel（通知，fire-and-forget）
 * 4. close → session/close + kill 子进程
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
  /** daemon DB session ID */
  sessionId: string
  /** Goose ACP session ID (YYYYMMDD_N 格式) */
  extSessionId: string
  /** ACP 连接 */
  conn: ClientSideConnection
  /** goose acp 子进程 */
  proc: ChildProcess
  /** Prompt 输入流 */
  input: AsyncIterable<SDKUserMessage>
  /** 注册 session/update 回调 */
  onUpdate(handler: SessionUpdateHandler): void
}

export class GooseRuntimeSession implements IRuntimeSession {
  readonly sessionId: string
  private readonly extSessionId: string
  private readonly conn: ClientSideConnection
  private readonly proc: ChildProcess
  private readonly input: AsyncIterable<SDKUserMessage>
  private readonly onUpdateConnection: (handler: SessionUpdateHandler) => void

  private _status: 'idle' | 'turn-running' | 'closing' | 'dead' = 'idle'
  private _interrupted = false

  constructor(init: GooseSessionInit) {
    this.sessionId = init.sessionId
    this.extSessionId = init.extSessionId
    this.conn = init.conn
    this.proc = init.proc
    this.input = init.input
    this.onUpdateConnection = init.onUpdate
  }

  // ─── IRuntimeSession 方法 ────────────────────────────────────────────

  async *messages(): AsyncGenerator<SDKMessage> {
    try {
      for await (const userMsg of this.input) {
        const text = extractTextContent(userMsg)
        if (!text) continue

        this._status = 'turn-running'

        // 收集本轮 session/update 消息
        const pendingMessages: SDKMessage[] = []
        let turnCompleted = false

        // 注册 per-turn session/update 回调
        const handleUpdate: SessionUpdateHandler = (update) => {
          const runtimeMessages = convertSessionUpdate(update)
          for (const rm of runtimeMessages) {
            pendingMessages.push(toSDKMessage(rm))
          }
        }

        // 在发 prompt 前注册回调（避免丢失事件）
        this.onUpdateConnection(handleUpdate)

        // 发送 prompt（异步）
        this.conn
          .prompt({
            sessionId: this.extSessionId,
            prompt: [{ type: 'text', text }],
          })
          .then((result) => {
            const stopReason = (result as Record<string, unknown>).stopReason as string | undefined
            if (stopReason === 'cancelled') {
              pendingMessages.push(toSDKMessage({ type: 'interrupted' }))
            } else if (stopReason === 'end_turn') {
              pendingMessages.push(
                toSDKMessage({ type: 'result', status: 'success', text: 'Turn completed' }),
              )
            } else {
              const reason = stopReason ?? 'unknown stop reason'
              pendingMessages.push(toSDKMessage({ type: 'result', status: 'error', text: reason }))
            }
            turnCompleted = true
          })
          .catch((err) => {
            const msg = err instanceof Error ? err.message : String(err)
            pendingMessages.push(toSDKMessage({ type: 'result', status: 'error', text: msg }))
            turnCompleted = true
          })

        // 消费消息：轮询 pendingMessages + turnCompleted
        while (this._status === 'turn-running') {
          // pump pending
          while (pendingMessages.length > 0) {
            yield pendingMessages.shift()!
          }

          if (turnCompleted) break
          if (this._interrupted) {
            this.conn.cancel({ sessionId: this.extSessionId })
          }

          // 小 sleep 避免 CPU 空转
          await new Promise((resolve) => setTimeout(resolve, 20))
        }

        // drain 剩余的 pending（result 等）
        while (pendingMessages.length > 0) {
          yield pendingMessages.shift()!
        }

        this._interrupted = false
        if (this._status === 'turn-running') {
          this._status = 'idle'
        }
      }
    } finally {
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
      // ignore — session 可能已不存在
    }

    this._cleanup()
  }

  // ─── helpers ──────────────────────────────────────────────────────────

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

/**
 * 从 SDKUserMessage 中提取纯文本内容。
 * 取 text block 的文本内容，跳过 tool_result 等非文本内容。
 */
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
