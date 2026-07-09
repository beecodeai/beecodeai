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
import type { RuntimeResourceScope } from '../../resources/interface'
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
  /** 资源管控 scope（框架注入，用于 attach CLI 进程 PID） */
  resourceScope?: RuntimeResourceScope
}

export class CodeBuddyRuntimeSession implements IRuntimeSession {
  readonly sessionId: string
  /** CodeBuddy 服务端 session ID，供调用方持久化到 runtime_session_id */
  readonly codebuddySessionId: string
  private readonly cbSession: Session
  private readonly input: AsyncIterable<SDKUserMessage>
  private readonly resourceScope?: RuntimeResourceScope

  private _status: SessionStatus = 'idle'
  private _lastTurnAt: number | undefined
  private _interrupted = false
  private _pidAttached = false

  constructor(init: CodeBuddySessionInit) {
    this.sessionId = init.sessionId
    this.cbSession = init.cbSession
    this.codebuddySessionId = init.cbSession.sessionId
    this.input = init.input
    this.resourceScope = init.resourceScope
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

        // 首次 send() 触发 CLI 进程启动（lazy connect），尝试 attach PID 到 cgroup。
        // SDK 的 ProcessTransport 将 ChildProcess 存在私有字段 _transport.process 中，
        // 无公开 getter，只能通过私有字段访问获取 PID。
        //
        // fail-closed: attachPid 失败时立即关闭 CLI 进程（不是 fire-and-forget 忽略错误），
        // 避免 session 声明 hardKill/resourceStats=true 但实际无 cgroup 管控。
        if (this.resourceScope && !this._pidAttached) {
          // biome-ignore lint/suspicious/noExplicitAny: private SDK field _transport has no public API
          const transport = (this.cbSession as any)._transport as
            | { process?: { pid?: number } }
            | undefined
          if (transport?.process?.pid !== undefined) {
            const pid = transport.process.pid
            try {
              await this.resourceScope.attachPid(pid)
              this._pidAttached = true
            } catch (err: unknown) {
              // fail-closed: cgroup 写入失败 → 不可在此 session 上继续运行
              console.error(
                `[codebuddy] attachPid failed for session ${this.sessionId} (pid=${pid}): ${String(err)}, failing closed`,
              )
              try {
                this.cbSession.close()
              } catch {
                // best-effort
              }
              this._status = 'dead'
              yield toSDKMessage({
                type: 'result',
                status: 'error',
                text: `cgroup attach failed: ${String(err)}`,
              })
              return
            }
          } else {
            // PID 不可用 = 无法证明进程已 cgroup 管控 → fail-closed
            // 有 resourceScope 但拿不到 PID，声明 hardKill/resourceStats 就是假支持
            console.error(
              `[codebuddy] PID not available for session ${this.sessionId}, cgroup attach impossible, failing closed`,
            )
            try {
              this.cbSession.close()
            } catch {
              // best-effort
            }
            this._status = 'dead'
            yield toSDKMessage({
              type: 'result',
              status: 'error',
              text: 'cgroup attach failed: CLI process PID not available',
            })
            return
          }
        }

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
