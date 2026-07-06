/**
 * CodeBuddyRuntimeSession — IRuntimeSession 的 CodeBuddy V2 Session API 实现
 *
 * 对标 OpenCodeRuntimeSession 的 per-turn send/stream 模式：
 *   for-await (userMsg of input) → session.send(text) → for-await (msg of session.stream()) → yield
 *
 * 和 ClaudeRuntimeSession 不同（后者是 1 个 query 全生命周期），
 * CodeBuddy 的 V2 Session API 是 send/stream 复用同一 session。
 */

import type { SDKMessage, SDKUserMessage } from '@anthropic-ai/claude-agent-sdk'
import type { Session } from '@tencent-ai/agent-sdk'
import type { SessionStatus } from '../../session/sdk-adapter'
import type { IRuntimeSession } from '../interface'
import { toSDKMessage } from '../types'
import { convertCodeBuddyMessage } from './converter'

/** CodeBuddyRuntimeSession 初始化参数 */
export interface CodeBuddySessionInit {
  sessionId: string
  /** CodeBuddy V2 Session 实例 */
  cbSession: Session
  /** Prompt 输入流 */
  input: AsyncIterable<SDKUserMessage>
}

export class CodeBuddyRuntimeSession implements IRuntimeSession {
  readonly sessionId: string
  /** CodeBuddy 服务端 session ID，供调用方持久化到 runtime_session_id */
  readonly codebuddySessionId: string
  private readonly cbSession: Session
  private readonly input: AsyncIterable<SDKUserMessage>

  private _status: SessionStatus = 'idle'
  private _lastTurnAt: number | undefined
  private _interrupted = false

  constructor(init: CodeBuddySessionInit) {
    this.sessionId = init.sessionId
    this.cbSession = init.cbSession
    this.codebuddySessionId = init.cbSession.sessionId
    this.input = init.input
  }

  get status(): SessionStatus {
    return this._status
  }

  get lastTurnStartedAt(): number | undefined {
    return this._lastTurnAt
  }

  markTurnStart(): void {
    if (this._status === 'dead' || this._status === 'closing') return
    this._status = 'turn-running'
    this._lastTurnAt = Date.now()
    this._interrupted = false
  }

  // ─── IRuntimeSession 方法 ──────────────────────────────────────

  async *messages(): AsyncGenerator<SDKMessage> {
    try {
      let initYielded = false

      for await (const userMsg of this.input) {
        this._status = 'turn-running'
        this._lastTurnAt = Date.now()
        this._interrupted = false

        // 提取纯文本内容
        const text = extractTextContent(userMsg)
        if (!text) continue

        // 发送消息到 CodeBuddy session
        await this.cbSession.send(text)

        // 消费流式响应到 result
        try {
          for await (const msg of this.cbSession.stream()) {
            // result 到达时检查中断标志，产出 interrupted 而非 result:success
            if (msg.type === 'result') {
              if (this._interrupted) {
                yield toSDKMessage({ type: 'interrupted' })
              } else {
                const sdkMsg = convertCodeBuddyMessage(msg)
                if (sdkMsg) yield sdkMsg
              }
              break
            }

            const sdkMsg = convertCodeBuddyMessage(msg)
            if (sdkMsg) {
              // 确保 system/init 只 yield 一次（每次 turn 的 stream 都会产出 init）
              if (
                sdkMsg.type === 'system' &&
                (sdkMsg as Record<string, unknown>).subtype === 'init'
              ) {
                if (!initYielded) {
                  initYielded = true
                  yield sdkMsg
                }
                continue
              }
              yield sdkMsg
            }
          }
        } catch (err) {
          if (this._interrupted) {
            yield toSDKMessage({ type: 'interrupted' })
            this._interrupted = false
          } else {
            const errMsg = err instanceof Error ? err.message : String(err)
            yield toSDKMessage({ type: 'result', status: 'error', text: errMsg })
            this._status = 'dead'
            return
          }
        }

        if (this._status === 'turn-running') {
          this._status = 'idle'
        }
      }
    } finally {
      try {
        this.cbSession.close()
      } catch {
        // best-effort
      }
    }
  }

  async interrupt(): Promise<void> {
    if (this._status !== 'turn-running') return
    this._interrupted = true
    try {
      await this.cbSession.interrupt()
    } catch {
      // ignore
    }
  }

  async close(): Promise<void> {
    if (this._status === 'dead') return
    this._status = 'closing'
    try {
      this.cbSession.close()
    } catch {
      // best-effort
    }
  }
}

// ─── helpers ──────────────────────────────────────────────────────────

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
