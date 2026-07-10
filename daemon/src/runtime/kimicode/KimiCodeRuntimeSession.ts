/**
 * KimiCodeRuntimeSession — IRuntimeSession 的 Kimi Code SDK 实现
 *
 * 适配模式：拉-驱-推 循环
 *   for await (userMsg of input) → session.prompt() → onEvent → EventQueue → yield
 *
 * Kimi SDK 的 onEvent 是 push 模式回调，通过 EventQueue 桥接为 pull 模式的
 * AsyncGenerator。每个 turn 消费事件队列直到 turn.ended。
 *
 * delta 按 messageId 分桶累积，turn.ended 时逐条 flush 全量文本/思考。
 */

import type { SDKMessage, SDKUserMessage } from '@anthropic-ai/claude-agent-sdk'
import type { SessionStatus } from '../../session/sdk-adapter'
import type {
  IRuntimeSession,
  PromptResult,
  RuntimeContextUsageResult,
  RuntimeInput,
} from '../interface'
import { combinedInputSource } from '../shared/combined-input'
import { InputInbox } from '../shared/input-inbox'
import { toSDKMessage } from '../types'
import { convertEvent, getDeltaText, type KimiEvent } from './converter'

// ─── 动态类型（避免 zod v4 污染 daemon）────────────────────────────
export interface KimiSession {
  readonly id: string
  onEvent(listener: (event: KimiEvent) => void): () => void
  setApprovalHandler(handler: ((req: unknown) => { decision: string }) | undefined): void
  prompt(input: string): Promise<void>
  cancel(): Promise<void>
  getUsage(): Promise<{ total?: { input_tokens?: number; output_tokens?: number } } | undefined>
  getStatus?(): Promise<{
    contextTokens: number
    maxContextTokens: number
    contextUsage: number
    model?: string
  }>
  close(): Promise<void>
}

export interface KimiHarness {
  close(): Promise<void>
}

// ─── EventQueue（push/pull 桥接）────────────────────────────────────
class EventQueue<T> {
  private items: T[] = []
  private resolvers: Array<(value: IteratorResult<T>) => void> = []
  private _done = false

  push(item: T): void {
    if (this._done) return
    const resolver = this.resolvers.shift()
    if (resolver) {
      resolver({ value: item, done: false })
      return
    }
    this.items.push(item)
  }

  close(): void {
    this._done = true
    for (const r of this.resolvers) {
      r({ value: undefined as unknown as T, done: true })
    }
    this.resolvers = []
  }

  async next(): Promise<IteratorResult<T>> {
    if (this.items.length > 0) {
      return { value: this.items.shift()!, done: false }
    }
    if (this._done) {
      return { value: undefined as unknown as T, done: true }
    }
    return new Promise((resolve) => {
      this.resolvers.push(resolve)
    })
  }

  [Symbol.asyncIterator](): AsyncIterator<T> {
    return { next: () => this.next() }
  }
}

// ─── 累积 buffer ────────────────────────────────────────────────────

/** delta 事件无 messageId（仅 turnId），按 turn 内单桶累积 */
interface TurnBuffer {
  text: string
  thinking: string
}

// ─── init 参数 ───────────────────────────────────────────────────────
export interface KimiSessionInit {
  sessionId: string
  harness: KimiHarness
  session: KimiSession
  /** Model 名称（用于 system/init 消息） */
  model: string
  input?: AsyncIterable<SDKUserMessage>
}

// ─── KimiCodeRuntimeSession ──────────────────────────────────────────

export class KimiCodeRuntimeSession implements IRuntimeSession {
  readonly sessionId: string
  private readonly harness: KimiHarness
  private readonly session: KimiSession
  private readonly model: string
  input?: AsyncIterable<SDKUserMessage>
  readonly #inputQueue = new InputInbox<SDKUserMessage>()
  #legacyInput?: AsyncIterable<SDKUserMessage>
  private _status: SessionStatus = 'idle'
  private _lastTurnAt: number | undefined
  private _interrupted = false

  constructor(init: KimiSessionInit) {
    this.sessionId = init.sessionId
    this.harness = init.harness
    this.session = init.session
    this.model = init.model
    this.#legacyInput = init.input
  }

  get status(): SessionStatus {
    return this._status
  }

  get lastTurnStartedAt(): number | undefined {
    return this._lastTurnAt
  }

  /** 标记 turn 开始（registry 调用） */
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

  // ─── IRuntimeSession 方法 ────────────────────────────────────

  async *messages(): AsyncGenerator<SDKMessage> {
    // 1. 订阅事件
    const eventQueue = new EventQueue<KimiEvent>()
    const unsub = this.session.onEvent((event) => eventQueue.push(event))

    // 2. 自动 approve（YOLO 模式）
    this.session.setApprovalHandler(() => ({ decision: 'approved' }))

    // 3. 开始 agent 循环
    try {
      for await (const userMsg of combinedInputSource(this.#legacyInput, this.#inputQueue)) {
        const text = extractTextContent(userMsg)
        if (!text) continue

        // 开始 turn
        this._status = 'turn-running'
        this._lastTurnAt = Date.now()

        // 发送 prompt（fire-and-forget）
        await this.session.prompt(text)

        // 消费事件直到 turn 结束
        let turnEnded = false
        const buf: TurnBuffer = { text: '', thinking: '' }

        for await (const event of eventQueue) {
          const type = typeof event.type === 'string' ? event.type : ''

          // 错误事件优先处理：即使 turnEnded=true，error 也必须暴露
          if (type === 'error') {
            const errMsg = typeof event.message === 'string' ? event.message : 'Kimi Code error'
            yield toSDKMessage({
              type: 'result',
              status: 'error',
              text: errMsg,
            })
            this._status = 'dead'
            return
          }

          if (turnEnded) break

          switch (type) {
            // ── delta：累积（无 messageId，按 turn 内单桶）──
            case 'assistant.delta': {
              buf.text += getDeltaText(event)
              break
            }

            case 'thinking.delta': {
              buf.thinking += getDeltaText(event)
              break
            }

            // ── turn 结束：flush + result ──
            case 'turn.ended': {
              if (buf.thinking) {
                yield toSDKMessage({ type: 'thinking', content: buf.thinking })
              }
              if (buf.text) {
                yield toSDKMessage({ type: 'text', content: buf.text })
              }
              let usage: unknown
              try {
                const u = await this.session.getUsage()
                if (u?.total) usage = u.total
              } catch {
                // getUsage 失败不影响主流程
              }
              yield toSDKMessage({
                type: 'result',
                status: 'success',
                text: 'Turn completed',
                usage,
              })
              turnEnded = true
              // 不立即 break：turn.ended 后可能还有队列中的 error
              break
            }

            // ── 中断 ──
            case 'turn.step.interrupted': {
              if (this._interrupted) {
                yield toSDKMessage({ type: 'interrupted' })
                turnEnded = true
                break
              }
              const errMsg = getErrorMessage(event)
              if (errMsg) {
                yield toSDKMessage({
                  type: 'result',
                  status: 'error',
                  text: errMsg,
                })
                this._status = 'dead'
                return
              }
              break
            }

            // ── 错误 ──
            case 'error': {
              const errMsg = getErrorMessage(event) || 'Kimi Code error'
              yield toSDKMessage({
                type: 'result',
                status: 'error',
                text: errMsg,
              })
              this._status = 'dead'
              return
            }

            // ── 其他事件走 converter ──
            default: {
              const rms = convertEvent(event)
              for (const rm of rms) {
                yield toSDKMessage(rm)
              }
              break
            }
          }

          // switch 之后检查：turnEnded 时 break for-await 循环
          // 必须在 switch 之后，不能放在 for-await 顶部（因为 for-await
          // 每次迭代先调用 eventQueue.next() 再进入循环体，顶部检查无法
          // 阻止 next() 调用导致的永久等待）。
          if (turnEnded) break
        }

        if (this._status === 'turn-running') {
          this._status = 'idle'
        }
        this._interrupted = false
      }
    } finally {
      unsub()
      this.#inputQueue.close()
    }
  }

  async interrupt(): Promise<void> {
    if (this._status !== 'turn-running') return
    this._interrupted = true
    try {
      await this.session.cancel()
    } catch {
      // cancel 可能因 turn 已结束而失败，忽略
    }
  }

  async close(): Promise<void> {
    if (this._status === 'dead') return
    this._status = 'closing'
    this.#inputQueue.close()
    try {
      await this.session.close()
    } catch {
      // ignore close errors
    }
    try {
      await this.harness.close()
    } catch {
      // ignore close errors
    }
  }

  /** 获取当前上下文窗口用量（映射 getStatus） */
  async getContextUsage(): Promise<RuntimeContextUsageResult> {
    try {
      const s = await this.session.getStatus?.()
      if (!s) {
        return {
          status: 'unavailable',
          reason: 'no_data',
          message: '无法获取 Kimi Code 上下文窗口状态。',
        }
      }
      return {
        status: 'available',
        level: 'basic',
        usage: {
          totalTokens: s.contextTokens,
          maxTokens: s.maxContextTokens,
          rawMaxTokens: s.maxContextTokens,
          percentage: s.contextUsage * 100,
          model: s.model ?? '',
          source: 'kimicode.getStatus',
        },
      }
    } catch {
      return {
        status: 'unavailable',
        reason: 'no_data',
        message: 'Kimi Code SDK getStatus() 调用失败。',
      }
    }
  }
}

function getErrorMessage(event: KimiEvent): string | undefined {
  const record = event as unknown as Record<string, unknown>
  if (typeof record.message === 'string' && record.message) return record.message
  if (typeof record.error === 'string' && record.error) return record.error
  if (record.error && typeof record.error === 'object') {
    const error = record.error as Record<string, unknown>
    if (typeof error.message === 'string' && error.message) return error.message
  }
  return undefined
}

// ─── helpers ────────────────────────────────────────────────────────

/**
 * 从 SDKUserMessage 中提取纯文本内容。
 * 取 text block 的文本内容，跳过 tool_result 等非文本内容。
 */
function extractTextContent(msg: SDKUserMessage): string {
  const content = (msg as unknown as Record<string, unknown>)?.message as
    | Record<string, unknown>
    | undefined
  if (!content) return ''
  const msgContent = content.content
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
