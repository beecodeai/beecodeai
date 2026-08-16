/**
 * ClaudeRuntimeSession — IRuntimeSession 的 Claude SDK 实现
 *
 * push→pull 桥接：InputInbox 暴露为 AsyncIterable 喂给 SDK query()，
 * SDK 的 detached streamInput() 从 inbox drain → write stdin。
 * prompt() 往 inbox push 即可，mid-turn 注入由 SDK 原生 stdin 常开保证。
 */

import type { Query, SDKUserMessage } from '@anthropic-ai/claude-agent-sdk'
import type { SessionStatus } from '../../session/sdk-adapter'
import type {
  IRuntimeSession,
  PromptResult,
  RuntimeContextUsageResult,
  RuntimeInput,
} from '../interface'
import type { InputInbox } from '../shared/input-inbox'

/** ClaudeRuntimeSession 初始化参数 */
export interface ClaudeSessionInit {
  sessionId: number
  runtimeSessionId: string
  query: Query
  inbox: InputInbox<SDKUserMessage>
}

export class ClaudeRuntimeSession implements IRuntimeSession {
  readonly sessionId: number
  readonly runtimeSessionId: string
  private readonly query: Query
  private readonly inbox: InputInbox<SDKUserMessage>
  private _status: SessionStatus = 'idle'
  private _lastTurnAt: number | undefined
  private _closing = false
  private queryClosePromise: Promise<void> | undefined

  constructor(init: ClaudeSessionInit) {
    this.sessionId = init.sessionId
    this.runtimeSessionId = init.runtimeSessionId
    this.query = init.query
    this.inbox = init.inbox
  }

  get status(): SessionStatus {
    return this._status
  }

  get lastTurnStartedAt(): number | undefined {
    return this._lastTurnAt
  }

  // ─── IRuntimeSession: prompt() ────────────────────────────────

  async prompt(input: RuntimeInput): Promise<PromptResult> {
    if (this._closing || this._status === 'dead') {
      const reason: 'session-closing' | 'session-dead' =
        this._status === 'dead' ? 'session-dead' : 'session-closing'
      return { disposition: 'dropped', reason }
    }

    const wasIdle = this._status === 'idle'

    // push 到 inbox → SDK streamInput 立即 drain → write stdin
    await this.inbox.push({
      type: 'user',
      message: { role: 'user', content: input.text },
      parent_tool_use_id: null,
    } as unknown as SDKUserMessage)

    // 立即置状态为非 idle，确保连续 prompt() 在首输出前到达时也能正确报 disposition
    if (this._status === 'idle') {
      this._status = 'turn-running'
      this._lastTurnAt = Date.now()
    }

    return { disposition: wasIdle ? 'started-turn' : 'steered-turn' }
  }

  // ─── IRuntimeSession: messages() ─────────────────────────────────

  async *messages(): AsyncGenerator<import('../../runtime/interface').RuntimeOutput> {
    let streamError: unknown
    let receivedCloseResult = false
    try {
      for await (const msg of this.query) {
        const m = msg as { type: string; subtype?: string }
        if (m.type === 'result') {
          if (this._status === 'turn-running') {
            this._status = 'idle'
          }
          this._lastTurnAt = undefined
        }

        // Internal telemetry / lifecycle events: keep raw for auditing,
        // skip normalized — they are never user-visible content.
        // Filters live here so sink-factory stays runtime-agnostic.
        // Note: system/init is kept — it marks turn boundaries and carries
        // model/tools/permission context that is valuable to the user.
        if (m.type === 'system') {
          if (m.subtype === 'thinking_tokens') {
            yield { raw: msg, normalized: [], rawContentType: 'sdk_message' }
            continue
          }
          // task_started / task_notification: redundant with ToolUseBlock + user.tool_result
          if (m.subtype === 'task_started' || m.subtype === 'task_notification') {
            yield { raw: msg, normalized: [], rawContentType: 'sdk_message' }
            continue
          }
        }

        // 空 thinking block 过滤：raw 完整保留，normalized 移除空 thinking
        // deepseek-v4-pro 等模型可能在 thinking 模式下产出 thinking: "" 的 block，
        // 这类 block 没有用户可见价值，但保留在 raw 中作为审计事实
        if (m.type === 'assistant') {
          const msg2 = msg as {
            message?: {
              content?: Array<{ type: string; thinking?: string; [key: string]: unknown }>
            }
          }
          if (Array.isArray(msg2.message?.content)) {
            const blocks = msg2.message.content
            const hasEmptyThinking = blocks.some(
              (b) => b.type === 'thinking' && (b.thinking ?? '').trim() === '',
            )
            if (hasEmptyThinking) {
              const filtered = blocks.filter(
                (b) => !(b.type === 'thinking' && (b.thinking ?? '').trim() === ''),
              )
              // 过滤后无 content → 不产出 normalized，避免空 assistant 消息广播
              if (filtered.length === 0) {
                yield {
                  raw: msg,
                  normalized: [],
                  rawContentType: 'sdk_message',
                }
                continue
              }
              // 有剩余 content（如 text/tool_use）→ 产出清理后的 normalized
              const cleaned = {
                ...msg,
                message: { ...msg2.message, content: filtered },
              }
              yield {
                raw: msg,
                normalized: [cleaned],
                rawContentType: 'sdk_message',
              }
              continue
            }
          }
        }

        yield { raw: msg, normalized: [msg], rawContentType: 'sdk_message' }
        if (this._closing && m.type === 'result') {
          receivedCloseResult = true
          // Returning from a for-await loop invokes the Query iterator's own
          // return(). Mark that cleanup as owned here so finally does not call
          // Query.return() a second time.
          this.queryClosePromise ??= Promise.resolve()
          return
        }
      }
    } catch (error) {
      if (receivedCloseResult && isDuplicateResultExitError(error)) return
      streamError = error
      throw error
    } finally {
      await this.closeQuery(streamError)
    }
  }

  /** 启动后台消费循环（output 侧已由调用方通过 messages() 消费） */
  start(): void {
    // 不创建独立的 consumer 循环；output 由 messages() 拉取
  }

  // ─── IRuntimeSession: interrupt / close ────────────────────────

  async interrupt(): Promise<void> {
    if (this._status !== 'turn-running') return
    try {
      await this.query.interrupt()
    } catch {
      // SDK 端 interrupt 抛错时忽略
    }
  }

  async close(): Promise<void> {
    if (this._status === 'dead' || this._closing) return
    const wasIdle = this._status === 'idle'
    this._closing = true
    this._status = 'closing'
    this.inbox.close() // ← 关闭 inbox → iterator return → streamInput 收尾 → endInput() → stdin EOF
    // An idle Query has already emitted its terminal result, so there is no
    // remaining turn output to drain. Release it now instead of relying on the
    // CLI to notice stdin EOF and exit before the Worker control timeout.
    if (wasIdle) {
      await this.closeQuery(undefined)
    } else {
      try {
        await this.query.interrupt()
      } catch {
        // The output consumer owns the authoritative stream/transport error.
      }
    }
  }

  async getContextUsage(): Promise<RuntimeContextUsageResult> {
    try {
      const usage = await this.query.getContextUsage()
      return {
        status: 'available',
        level: 'full',
        usage: {
          totalTokens: usage.totalTokens,
          maxTokens: usage.maxTokens,
          percentage: usage.percentage,
          rawMaxTokens: usage.rawMaxTokens,
          categories: usage.categories,
          gridRows: usage.gridRows,
          model: usage.model,
        },
      }
    } catch {
      return {
        status: 'unavailable',
        reason: 'no_data',
        message: 'Claude Code SDK getContextUsage() 调用失败。',
      }
    }
  }

  private closeQuery(streamError: unknown): Promise<void> {
    if (!this.queryClosePromise) {
      this.queryClosePromise = closeClaudeQuery(this.query, streamError)
    }
    return this.queryClosePromise
  }
}

function isDuplicateResultExitError(error: unknown): boolean {
  return error instanceof Error && error.message.startsWith('Claude Code returned an error result:')
}

async function closeClaudeQuery(query: Query, streamError: unknown): Promise<void> {
  try {
    await query.return(undefined)
  } catch (cleanupError) {
    if (streamError !== undefined) {
      throw new AggregateError(
        [streamError, cleanupError],
        'Claude output stream and Query cleanup failed',
      )
    }
    throw cleanupError
  }
}
