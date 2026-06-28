/**
 * CodexRuntimeSession — IRuntimeSession 的 app-server 实现
 *
 * 适配模式：拉-驱-推 循环
 *   for await (userMsg of input) → client.turn.run() → onEvent → EventQueue → yield
 *
 * 输入通过构造时的 input 流注入（Route S）。
 * 每个 turn 使用 turn.run()（内置 notification 订阅/turnId 过滤/completionTimeoutMs 兜底），
 * onEvent 回调将事件推入 EventQueue，messages() 生成器从 EventQueue 拉取并流式 yield。
 *
 * interrupt() 通过 AbortSignal 中断 turn.run()。
 */

import type { SDKMessage, SDKUserMessage } from '@anthropic-ai/claude-agent-sdk'
import type { ManagedAppServerClient } from 'codex-app-server-client'
import type { SessionStatus } from '../../session/sdk-adapter'
import type { IRuntimeSession } from '../interface'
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
  /** Prompt 输入流（Route S: consumeEvents AsyncIterable） */
  input: AsyncIterable<SDKUserMessage>
  /** model 名称 */
  model?: string
  /** reasoning effort: 'minimal' | 'low' | 'medium' | 'high' | 'xhigh' */
  effort?: string
}

export class CodexRuntimeSession implements IRuntimeSession {
  readonly sessionId: string
  private readonly client: ManagedAppServerClient
  private readonly threadId: string
  private readonly input: AsyncIterable<SDKUserMessage>
  private readonly model: string
  private readonly effort: string | undefined
  private _status: SessionStatus = 'idle'
  private _lastTurnAt: number | undefined
  private _abortController: AbortController | null = null
  private _interrupted = false
  private _currentTurnId: string | null = null

  constructor(init: CodexSessionInit) {
    this.sessionId = init.sessionId
    this.client = init.client
    this.threadId = init.threadId
    this.input = init.input
    this.model = init.model ?? 'codex'
    this.effort = init.effort
  }

  get status(): SessionStatus {
    return this._status
  }

  get lastTurnStartedAt(): number | undefined {
    return this._lastTurnAt
  }

  // ─── IRuntimeSession 方法 ──────────────────────────────────────

  async *messages(): AsyncGenerator<SDKMessage> {
    try {
      for await (const userMsg of this.input) {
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
                    effort: this.effort as
                      | 'minimal'
                      | 'low'
                      | 'medium'
                      | 'high'
                      | 'xhigh',
                  }
                : {}),
            },
            {
              signal: this._abortController.signal,
              completionTimeoutMs: 5 * 60 * 1000, // 5min 兜底 (#28495)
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
            case 'turn/completed':
              yield toSDKMessage({
                type: 'result',
                status: 'success',
                text: 'Turn completed',
                usage: event.params.usage,
              })
              break
            case 'turn/started':
              // 保存 turnId 供 interrupt 使用
              if (event.params.turn && typeof event.params.turn === 'object') {
                this._currentTurnId = (event.params.turn as { id?: string }).id ?? null
              }
              break
            default:
              // item/started, item/agentMessage/delta 暂不处理
              break
          }
        }

        // 检查 turn.run() 的最终结果
        turnError = eventQueue.errorValue

        try {
          await turnPromise
        } catch (err) {
          turnError = err instanceof Error ? err : new Error(String(err))
        }

        this._abortController = null

        if (turnError) {
          if (this._interrupted) {
            yield toSDKMessage({
              type: 'result',
              status: 'success',
              text: 'Turn interrupted',
            })
          } else {
            const errMsg = turnError.message
            console.error(`[codex-runtime] session ${this.sessionId} turn error: ${errMsg}`)
            yield toSDKMessage({
              type: 'terminated',
              reason: errMsg,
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
      // stream 结束 → 关闭 app-server client
      try {
        await this.client.close()
      } catch {
        // ignore close errors
      }
    }
  }

  async interrupt(): Promise<void> {
    if (this._status !== 'turn-running' || !this._abortController) return
    this._interrupted = true

    // 先尝试礼貌的 turn/interrupt
    if (this._currentTurnId) {
      try {
        await this.client.turn.interrupt({
          threadId: this.threadId,
          turnId: this._currentTurnId,
        })
      } catch {
        // interrupt 可能因 turn 已结束而失败，忽略
      }
    }

    // 兜底：abort signal（中断客户端等待）
    this._abortController.abort()
  }

  async close(): Promise<void> {
    if (this._status === 'dead') return
    this._status = 'closing'
    if (this._abortController) {
      this._interrupted = true
      this._abortController.abort()
    }
    try {
      await this.client.close()
    } catch {
      // ignore close errors
    }
  }

  markTurnStart(): void {
    if (this._status === 'dead' || this._status === 'closing') return
    this._status = 'turn-running'
    this._lastTurnAt = Date.now()
  }
}

// ─── helpers ──────────────────────────────────────────────────────────

/**
 * 从 SDKUserMessage 中提取纯文本内容。
 * 只取 text block 的文本内容，跳过 tool_result 等非文本内容。
 */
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
    // 跳过 tool_result — Codex 自己管理工具上下文
  }
  return parts.join('\n')
}
