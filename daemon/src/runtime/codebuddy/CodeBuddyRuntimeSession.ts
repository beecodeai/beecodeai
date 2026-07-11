/**
 * CodeBuddyRuntimeSession — IRuntimeSession 的 CodeBuddy V2 Session API 实现
 *
 * 临时桥接：内部 InputInbox 接收 prompt() push →
 * 现有 per-turn 逻辑继续从 queue drain。
 * 完整迁移见 #186（切 V1 Query API）。
 */

import type { SDKMessage, SDKUserMessage } from '@anthropic-ai/claude-agent-sdk'
import type { Session } from '@tencent-ai/agent-sdk'
import type { RuntimeResourceScope } from '../../resources/interface'
import type { SessionStatus } from '../../session/sdk-adapter'
import type { IRuntimeSession, PromptResult, RuntimeInput } from '../interface'
import { combinedInputSource } from '../shared/combined-input'
import { InputInbox } from '../shared/input-inbox'
import { toSDKMessage } from '../types'
import { convertCodeBuddyMessage } from './converter'

/** CodeBuddyRuntimeSession 初始化参数 */
export interface CodeBuddySessionInit {
  sessionId: string
  /** CodeBuddy V2 Session 实例 */
  cbSession: Session
  /** 资源管控 scope（框架注入，用于 attach CLI 进程 PID） */
  resourceScope?: RuntimeResourceScope
  input?: AsyncIterable<SDKUserMessage>
}

export class CodeBuddyRuntimeSession implements IRuntimeSession {
  readonly sessionId: string
  /** CodeBuddy 服务端 session ID，供调用方持久化到 runtime_session_id */
  readonly codebuddySessionId: string
  private readonly cbSession: Session
  private readonly resourceScope?: RuntimeResourceScope
  input?: AsyncIterable<SDKUserMessage>
  readonly #inputQueue = new InputInbox<SDKUserMessage>()
  #legacyInput?: AsyncIterable<SDKUserMessage>

  private _status: SessionStatus = 'idle'
  private _lastTurnAt: number | undefined
  private _interrupted = false
  private _pidAttached = false

  constructor(init: CodeBuddySessionInit) {
    this.sessionId = init.sessionId
    this.cbSession = init.cbSession
    this.codebuddySessionId = init.cbSession.sessionId
    this.resourceScope = init.resourceScope
    this.#legacyInput = init.input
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

  // ─── IRuntimeSession: prompt() ──────────────────────────────

  async prompt(input: RuntimeInput): Promise<PromptResult> {
    await this.#inputQueue.push({
      type: 'user',
      message: { role: 'user', content: input.text },
      parent_tool_use_id: null,
    } as unknown as SDKUserMessage)
    return { disposition: 'started-turn' }
  }

  // ─── IRuntimeSession 方法 ──────────────────────────────────────

  async *messages(): AsyncGenerator<SDKMessage> {
    try {
      let initYielded = false

      for await (const userMsg of combinedInputSource(this.#legacyInput, this.#inputQueue)) {
        this._status = 'turn-running'
        this._lastTurnAt = Date.now()
        this._interrupted = false

        const text = extractTextContent(userMsg)
        if (!text) continue

        await this.cbSession.send(text)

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
              console.error(
                `[codebuddy] attachPid failed for session ${this.sessionId} (pid=${pid}): ${String(err)}, failing closed`,
              )
              try {
                this.cbSession.close()
              } catch {
                /* best-effort */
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
            console.error(
              `[codebuddy] PID not available for session ${this.sessionId}, cgroup attach impossible, failing closed`,
            )
            try {
              this.cbSession.close()
            } catch {
              /* best-effort */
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

        try {
          for await (const msg of this.cbSession.stream()) {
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
        /* best-effort */
      }
      this.#inputQueue.close()
    }
  }

  async interrupt(): Promise<void> {
    if (this._status !== 'turn-running') return
    this._interrupted = true
    try {
      await this.cbSession.interrupt()
    } catch {
      /* ignore */
    }
  }

  async close(): Promise<void> {
    if (this._status === 'dead') return
    this._status = 'closing'
    this.#inputQueue.close()
    try {
      this.cbSession.close()
    } catch {
      /* best-effort */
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
