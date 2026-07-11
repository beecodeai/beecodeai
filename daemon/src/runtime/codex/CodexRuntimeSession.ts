/**
 * CodexRuntimeSession — IRuntimeSession 的 app-server 实现
 *
 * 临时桥接：内部 InputInbox 接收 prompt() push →
 * 现有 per-turn 逻辑继续从 queue drain。
 * 完整迁移见 #187（TurnOrientedSession + turn.start + steer）。
 */

import type { SDKMessage, SDKUserMessage } from '@anthropic-ai/claude-agent-sdk'
import type { ManagedAppServerClient } from 'codex-app-server-client'
import type { SessionStatus } from '../../session/sdk-adapter'
import type { IRuntimeSession, PromptResult, RuntimeInput } from '../interface'
import { combinedInputSource } from '../shared/combined-input'
import { InputInbox } from '../shared/input-inbox'
import { toSDKMessage } from '../types'
import { EventQueue, type TurnEvent } from './event-queue'
import type { AppServerThreadItem } from './message-mapper'
import { convertThreadItem } from './message-mapper'

/** CodexRuntimeSession 初始化参数 */
export interface CodexSessionInit {
  sessionId: string
  /** app-server 客户端（已连接、已握手） */
  client: ManagedAppServerClient
  /** Codex thread ID */
  threadId: string
  /** 临时兼容：旧测试通过 input 构造传参 */
  input?: AsyncIterable<SDKUserMessage>
  /** model 名称 */
  model?: string
  /** reasoning effort: 'minimal' | 'low' | 'medium' | 'high' | 'xhigh' */
  effort?: string
}

export class CodexRuntimeSession implements IRuntimeSession {
  readonly sessionId: string
  private readonly client: ManagedAppServerClient
  readonly threadId: string
  private readonly model: string
  private readonly effort: string | undefined
  private _status: SessionStatus = 'idle'
  private _lastTurnAt: number | undefined
  private _abortController: AbortController | null = null
  private _interrupted = false
  private _currentTurnId: string | null = null
  readonly #inputQueue = new InputInbox<SDKUserMessage>()
  #legacyInput?: AsyncIterable<SDKUserMessage>

  constructor(init: CodexSessionInit) {
    this.sessionId = init.sessionId
    this.client = init.client
    this.threadId = init.threadId
    this.model = init.model ?? 'codex'
    this.effort = init.effort
    // 临时兼容：旧测试通过 input 构造传参
    this.#legacyInput = init.input
  }

  get status(): SessionStatus {
    return this._status
  }

  get lastTurnStartedAt(): number | undefined {
    return this._lastTurnAt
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
      for await (const userMsg of combinedInputSource(this.#legacyInput, this.#inputQueue)) {
        // 提取纯文本内容（过滤 tool_result — Codex 自己管理工具上下文）
        const text = extractTextContent(userMsg)
        if (!text) continue

        // 开始 turn
        this._status = 'turn-running'
        this._lastTurnAt = Date.now()
        this._abortController = new AbortController()

        // EventQueue 桥接 onEvent 回调 → messages() 生成器
        const eventQueue = new EventQueue<TurnEvent>()

        // 启动 turn.run()（非阻塞，onEvent 推入 queue）
        const turnPromise = this.client.turn
          .run(
            {
              threadId: this.threadId,
              input: [{ type: 'text', text, text_elements: [] }],
              ...(this.effort
                ? {
                    effort: this.effort as 'minimal' | 'low' | 'medium' | 'high' | 'xhigh',
                  }
                : {}),
            },
            {
              signal: this._abortController.signal,
              completionTimeoutMs: 60 * 60 * 1000, // 1h 兜底
              onEvent: (event) => {
                eventQueue.push({
                  method: event.method,
                  params: event.params as Record<string, unknown>,
                })
              },
            },
          )
          .then(
            () => eventQueue.close(),
            (err) => eventQueue.error(err instanceof Error ? err : new Error(String(err))),
          )

        // 流式消费事件
        let turnError: Error | null = null
        for await (const event of eventQueue) {
          switch (event.method) {
            case 'item/completed': {
              const item = event.params.item as AppServerThreadItem
              if (!item) break
              const rms = convertThreadItem(item)
              for (const rm of rms) {
                yield toSDKMessage(rm)
              }
              break
            }

            case 'turn/completed': {
              const turn = event.params.turn as {
                status?: string
                error?: { message?: string; codexErrorInfo?: unknown } | null
              }
              if (turn?.status === 'failed') {
                const errMsg = turn.error?.message ?? 'Turn failed'
                console.error(
                  `[codex-runtime] session ${this.sessionId} turn failed:`,
                  errMsg.slice(0, 500),
                )
                yield toSDKMessage({
                  type: 'result',
                  status: 'error',
                  text: errMsg,
                })
              } else {
                yield toSDKMessage({
                  type: 'result',
                  status: 'success',
                  text: 'Turn completed',
                })
              }
              break
            }

            case 'turn/started':
              if (event.params.turn && typeof event.params.turn === 'object') {
                this._currentTurnId = (event.params.turn as { id?: string }).id ?? null
              }
              break

            // 以下为忽略事件
            case 'item/started':
            case 'item/agentMessage/delta':
            case 'error':
            case 'item/reasoning/textDelta':
            case 'item/reasoning/summaryTextDelta':
            case 'item/reasoning/summaryPartAdded':
            case 'item/commandExecution/outputDelta':
            case 'item/fileChange/outputDelta':
            case 'turn/diff/updated':
            case 'turn/plan/updated':
              break

            default:
              break
          }
        }

        turnError = eventQueue.errorValue
        try {
          await turnPromise
        } catch (err) {
          turnError = err instanceof Error ? err : new Error(String(err))
        }
        this._abortController = null
        if (turnError) {
          if (this._interrupted) {
            yield toSDKMessage({ type: 'interrupted' })
          } else {
            const errMsg = turnError.message
            console.error(`[codex-runtime] session ${this.sessionId} turn error: ${errMsg}`)
            yield toSDKMessage({
              type: 'result',
              status: 'error',
              text: errMsg,
            })
            this._status = 'dead'
            return
          }
        }
        this._interrupted = false
        if (this._status === 'turn-running') {
          this._status = 'idle'
        }
      }
    } finally {
      try {
        await this.client.close()
      } catch {
        /* ignore */
      }
      this.#inputQueue.close()
    }
  }

  async interrupt(): Promise<void> {
    if (this._status !== 'turn-running' || !this._abortController) return
    this._interrupted = true
    if (this._currentTurnId) {
      try {
        await this.client.turn.interrupt({ threadId: this.threadId, turnId: this._currentTurnId })
      } catch {
        /* ignore */
      }
    }
    this._abortController.abort()
  }

  async close(): Promise<void> {
    if (this._status === 'dead') return
    this._status = 'closing'
    this.#inputQueue.close()
    if (this._abortController) {
      this._interrupted = true
      this._abortController.abort()
    }
    try {
      await this.client.close()
    } catch {
      /* ignore */
    }
  }

  markTurnStart(): void {
    if (this._status === 'dead' || this._status === 'closing') return
    this._status = 'turn-running'
    this._lastTurnAt = Date.now()
  }
}

function extractTextContent(msg: SDKUserMessage): string {
  const content = msg?.message?.content
  if (!content) return ''
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  const parts: string[] = []
  for (const block of content) {
    if (block.type === 'text' && 'text' in block) {
      parts.push(block.text)
    }
  }
  return parts.join('\n')
}
