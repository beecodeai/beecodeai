/**
 * CodexRuntimeSession — IRuntimeSession 的 Codex SDK 实现
 *
 * 适配模式：拉-驱-拉 循环
 *   for await (userMsg of input) → thread.runStreamed(text) → for await (event)
 *
 * 输入通过构造时的 input 流注入（Route S）。
 * 每个 turn 创建一个新的 AbortController（Codex exec 一次一进程），
 * interrupt() 调 abort() 杀子进程。
 */

import type { SDKUserMessage } from '@anthropic-ai/claude-agent-sdk'
import type { Thread, ThreadEvent } from '@openai/codex-sdk'
import type { SessionStatus } from '../../session/sdk-adapter'
import type { IRuntimeSession } from '../interface'
import { toSDKMessage } from '../types'
import { convertThreadEvent } from './message-mapper'

/** CodexRuntimeSession 初始化参数 */
export interface CodexSessionInit {
  sessionId: string
  /** Codex Thread 实例 */
  thread: Thread
  /** Prompt 输入流（Route S: consumeEvents AsyncIterable） */
  input: AsyncIterable<SDKUserMessage>
  /** model 名称（用于 init 消息） */
  model?: string
  /** 首次 turn 完成、thread.id 可用时的回调（持久化 runtime_session_id） */
  onThreadReady?: (threadId: string) => Promise<void>
}

export class CodexRuntimeSession implements IRuntimeSession {
  readonly sessionId: string
  private readonly thread: Thread
  private readonly input: AsyncIterable<SDKUserMessage>
  private readonly model: string
  private readonly onThreadReady?: (threadId: string) => Promise<void>
  private _status: SessionStatus = 'idle'
  private _lastTurnAt: number | undefined
  private _abortController: AbortController | null = null
  private _interrupted = false
  private _threadIdPersisted = false

  constructor(init: CodexSessionInit) {
    this.sessionId = init.sessionId
    this.thread = init.thread
    this.input = init.input
    this.model = init.model ?? 'codex'
    this.onThreadReady = init.onThreadReady
  }

  get status(): SessionStatus {
    return this._status
  }

  get lastTurnStartedAt(): number | undefined {
    return this._lastTurnAt
  }

  // ─── IRuntimeSession 方法 ──────────────────────────────────────

  async *messages(): AsyncGenerator<import('@anthropic-ai/claude-agent-sdk').SDKMessage> {
    try {
      for await (const userMsg of this.input) {
        // 提取纯文本内容（过滤 tool_result — Codex 自己管理工具上下文）
        const text = extractTextContent(userMsg)
        if (!text) continue

        // 开始 turn
        this._status = 'turn-running'
        this._lastTurnAt = Date.now()
        this._abortController = new AbortController()

        try {
          const { events } = await this.thread.runStreamed(text, {
            signal: this._abortController.signal,
          })

          for await (const event of events) {
            // 检测中断
            if (this._abortController.signal.aborted) break

            // thread.started → 持久化 thread ID（仅首次）
            if (event.type === 'thread.started' && !this._threadIdPersisted) {
              this._threadIdPersisted = true
              if (this.onThreadReady) {
                await this.onThreadReady(event.thread_id)
              }
            }

            // 转换事件，传入真实 model 名
            const runtimeMsgs = convertThreadEvent(event, this.model)
            for (const rm of runtimeMsgs) {
              yield toSDKMessage(rm)
            }
          }
        } catch (err) {
          if (this._interrupted) {
            // 中断导致 → 正常结束 turn
            yield toSDKMessage({
              type: 'result',
              status: 'success',
              text: 'Turn interrupted',
            })
          } else {
            // 意外错误 → session dead
            const errMsg = err instanceof Error ? err.message : String(err)
            console.error(`[codex-runtime] session ${this.sessionId} turn error: ${errMsg}`)
            yield toSDKMessage({
              type: 'terminated',
              reason: errMsg,
            })
            this._status = 'dead'
            return
          }
        }

        this._abortController = null
        this._interrupted = false
        // turn 正常结束 → idle（仅在未 dead 时）
        if (this._status === 'turn-running') {
          this._status = 'idle'
        }
      }
    } finally {
      // stream 结束
    }
  }

  async interrupt(): Promise<void> {
    if (this._status !== 'turn-running' || !this._abortController) return
    this._interrupted = true
    this._abortController.abort()
  }

  async close(): Promise<void> {
    if (this._status === 'dead') return
    this._status = 'closing'
    // 取消在途 turn（如有）
    if (this._abortController) {
      this._interrupted = true
      this._abortController.abort()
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
