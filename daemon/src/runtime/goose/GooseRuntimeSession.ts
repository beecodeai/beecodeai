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
 * 1. session/prompt 是异步的 — 先注册回调，再发 prompt
 * 2. stopReason: end_turn/max_turn_requests → success; cancelled → interrupted;
 *    max_tokens/refusal → error
 * 3. interrupt → session/cancel（通知，fire-and-forget），不重复发送
 * 4. close → session/close + kill 子进程
 * 5. 监听 proc exit/error → 死连接时主动终止 messages()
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
  /** 系统提示词（可选），首轮 prompt 前注入 */
  systemPrompt?: string
}

export class GooseRuntimeSession implements IRuntimeSession {
  readonly sessionId: string
  /** Goose ACP session ID（YYYYMMDD_N 格式），供 session-lifecycle 持久化用 */
  readonly extSessionId: string
  private readonly conn: ClientSideConnection
  private readonly proc: ChildProcess
  private readonly input: AsyncIterable<SDKUserMessage>
  private readonly onUpdateConnection: (handler: SessionUpdateHandler) => void

  private readonly systemPrompt?: string

  private _status: 'idle' | 'turn-running' | 'closing' | 'dead' = 'idle'
  private _interrupted = false
  private _firstTurn = true
  /** 用于唤醒 messages() 的 for-await 阻塞 */
  private _wakeup: (() => void) | null = null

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
    // 监听子进程崩溃（idle 时也能感知死连接）
    const onProcError = (): void => {
      if (this._status !== 'dead') {
        this._status = 'dead'
        this._wakeup?.()
      }
    }
    this.proc.on('exit', onProcError)
    this.proc.on('error', onProcError)

    // 监听 connection 关闭（SDK 层感知对端断开）
    this.conn.signal.addEventListener('abort', onProcError)

    try {
      for await (const userMsg of this.input) {
        // 如果进程已死，提前退出
        if (this._status === 'dead') {
          yield toSDKMessage({ type: 'terminated', reason: 'process_died' })
          return
        }

        let text = extractTextContent(userMsg)
        if (!text) continue

        // 首轮注入系统提示词（与 Claude/Codex 对齐）
        if (this._firstTurn && this.systemPrompt) {
          text = `${this.systemPrompt}\n\n---\n\n${text}`
          this._firstTurn = false
        }

        this._status = 'turn-running'

        // 收集本轮 session/update 消息
        const pendingMessages: SDKMessage[] = []
        let turnCompleted = false
        let usage: unknown

        // 注册 per-turn session/update 回调
        const handleUpdate: SessionUpdateHandler = (update) => {
          const runtimeMessages = convertSessionUpdate(update)
          for (const rm of runtimeMessages) {
            pendingMessages.push(toSDKMessage(rm))
          }
          // 收集 usage 信息
          if ((update as Record<string, unknown>).sessionUpdate === 'usage_update') {
            const u = update as Record<string, unknown>
            if (u.used !== undefined || u.size !== undefined) {
              usage = { input_tokens: u.used, total: u.size }
            }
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
            // cancel 已在 interrupt() 中发出，标记后只发一次
            this._interrupted = false
          }

          // 小 sleep 避免 CPU 空转
          await new Promise((resolve) => setTimeout(resolve, 20))
        }

        // drain 剩余的 pending（result 等）
        while (pendingMessages.length > 0) {
          yield pendingMessages.shift()!
        }

        if (this._status === 'turn-running') {
          this._status = 'idle'
        }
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
