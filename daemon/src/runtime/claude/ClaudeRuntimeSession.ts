/**
 * ClaudeRuntimeSession — IRuntimeSession 的 Claude SDK 实现
 *
 * push→pull 桥接：InputInbox 暴露为 AsyncIterable 喂给 SDK query()，
 * SDK 的 detached streamInput() 从 inbox drain → write stdin。
 * prompt() 往 inbox push 即可，mid-turn 注入由 SDK 原生 stdin 常开保证。
 */

import type { Query, SDKMessage, SDKUserMessage } from '@anthropic-ai/claude-agent-sdk'
import type { SessionStatus } from '../../session/sdk-adapter'
import type {
  IRuntimeSession,
  PromptResult,
  RuntimeContextUsageResult,
  RuntimeInput,
} from '../interface'
import type { InputInbox } from '../shared/input-inbox'
import { toSDKMessage } from '../types'
import { normalizeClaudeMessage } from './message-normalizer'

/** ClaudeRuntimeSession 初始化参数 */
export interface ClaudeQueryBinding {
  query: Query
  inbox: InputInbox<SDKUserMessage>
}

export interface ClaudeSessionInit {
  sessionId: number
  runtimeSessionId: string
  query: Query
  inbox: InputInbox<SDKUserMessage>
  recreateQuery?: () => Promise<ClaudeQueryBinding>
}

export class ClaudeRuntimeSession implements IRuntimeSession {
  readonly sessionId: number
  readonly runtimeSessionId: string
  private query: Query | undefined
  private inbox: InputInbox<SDKUserMessage> | undefined
  private queryCreation: Promise<ClaudeQueryBinding> | undefined
  private readonly queryReadyWaiters = new Set<() => void>()
  private readonly recreateQuery: (() => Promise<ClaudeQueryBinding>) | undefined
  private _status: SessionStatus = 'idle'
  private _lastTurnAt: number | undefined
  private _closing = false
  private _interrupting = false
  private readonly queryClosePromises = new WeakMap<Query, Promise<void>>()

  constructor(init: ClaudeSessionInit) {
    this.sessionId = init.sessionId
    this.runtimeSessionId = init.runtimeSessionId
    this.query = init.query
    this.inbox = init.inbox
    this.recreateQuery = init.recreateQuery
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
    const binding = await this.ensureQuery()
    if (!binding) return { disposition: 'dropped', reason: 'session-closing' }

    // push 到 inbox → SDK streamInput 立即 drain → write stdin。
    //
    // Claude Code 会把 active turn 期间到达的普通输入按 queued_command
    // 附着到当前 tool_result 后，再以 mid-conversation system 内容送给模型。
    // 这条协议在部分 Anthropic-compatible Provider 上无法可靠驱动模型响应，
    // 即使消息已经进入 transcript 和请求上下文也可能不触发预期回复。
    // busy 输入因此显式使用 SDK 的 priority:'now'：抢占当前 turn，并把输入
    // 作为新的普通 user turn 处理，绕开 queued_command 的中途 system 路径。
    // 这是有意的 interrupt+new-turn 语义；当前工具可能被取消。idle 首条
    // 输入不设置 priority，shouldQuery 也不设置，交给 SDK 默认行为。
    await binding.inbox.push({
      type: 'user',
      message: { role: 'user', content: input.text },
      parent_tool_use_id: null,
      ...(!wasIdle && { priority: 'now' as const }),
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
    while (true) {
      const binding = await this.waitForQuery()
      if (!binding) return
      const { query: activeQuery, inbox: activeInbox } = binding
      let streamError: unknown
      let receivedCloseResult = false
      let interrupted = false
      let interruptionRaw: unknown = { type: 'interrupted' }
      let pendingAssistant: SDKMessage | undefined
      try {
        for await (const msg of activeQuery) {
          const m = msg as { type: string; subtype?: string; message?: { id?: string } }
          const assistantId = m.type === 'assistant' ? m.message?.id : undefined
          if (assistantId) {
            const pendingId = (
              pendingAssistant as unknown as { message?: { id?: string } } | undefined
            )?.message?.id
            if (pendingAssistant) {
              if (pendingId === assistantId) {
                yield {
                  raw: pendingAssistant,
                  normalized: [],
                  rawContentType: 'delta_chunk',
                }
              } else {
                yield normalizeClaudeMessage(pendingAssistant)
              }
            }
            pendingAssistant = msg
            continue
          }
          if (pendingAssistant && m.type === 'system' && m.subtype === 'status') {
            yield normalizeClaudeMessage(msg)
            continue
          }
          if (pendingAssistant) {
            yield normalizeClaudeMessage(pendingAssistant)
            pendingAssistant = undefined
          }
          if (this._interrupting && m.type === 'result') {
            interrupted = true
            interruptionRaw = msg
            break
          }
          if (m.type === 'result') {
            if (this._status === 'turn-running') {
              this._status = 'idle'
            }
            this._lastTurnAt = undefined
          }

          yield normalizeClaudeMessage(msg)
          if (this._closing && m.type === 'result') {
            receivedCloseResult = true
            this.queryClosePromises.set(activeQuery, Promise.resolve())
            return
          }
        }
        if (pendingAssistant) {
          yield normalizeClaudeMessage(pendingAssistant)
          pendingAssistant = undefined
        }
        interrupted = this._interrupting
      } catch (error) {
        if (pendingAssistant) {
          yield normalizeClaudeMessage(pendingAssistant)
          pendingAssistant = undefined
        }
        if (receivedCloseResult && isDuplicateResultExitError(error)) return
        if (this._interrupting && isDuplicateResultExitError(error)) {
          interrupted = true
          streamError = error
        } else {
          streamError = error
          throw error
        }
      } finally {
        if (interrupted || streamError !== undefined) activeInbox.close()
        await this.closeQuery(activeQuery, streamError)
      }

      if (!interrupted || this._closing) return
      if (this.query === activeQuery) {
        this.query = undefined
        this.inbox = undefined
      }
      this._interrupting = false
      this._status = 'idle'
      this._lastTurnAt = undefined
      yield {
        raw: interruptionRaw,
        normalized: [toSDKMessage({ type: 'interrupted' })],
        rawContentType: 'sdk_message',
      }
    }
  }

  /** 启动后台消费循环（output 侧已由调用方通过 messages() 消费） */
  start(): void {
    // 不创建独立的 consumer 循环；output 由 messages() 拉取
  }

  // ─── IRuntimeSession: interrupt / close ────────────────────────

  async interrupt(): Promise<void> {
    if (this._status !== 'turn-running' || this._interrupting) return
    this._interrupting = true
    try {
      await this.query?.interrupt()
    } catch {
      // SDK 端 interrupt 抛错时忽略
    }
  }

  async close(): Promise<void> {
    if (this._status === 'dead' || this._closing) return
    const wasIdle = this._status === 'idle'
    this._closing = true
    this._status = 'closing'
    this.inbox?.close()
    this.wakeQueryWaiters()
    // An idle Query has already emitted its terminal result, so there is no
    // remaining turn output to drain. Release it now instead of relying on the
    // CLI to notice stdin EOF and exit before the Worker control timeout.
    if (wasIdle) {
      if (this.query) await this.closeQuery(this.query, undefined)
    } else {
      try {
        await this.query?.interrupt()
      } catch {
        // The output consumer owns the authoritative stream/transport error.
      }
    }
  }

  async getContextUsage(): Promise<RuntimeContextUsageResult> {
    try {
      if (!this.query) throw new Error('Claude Query is not active')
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

  private async ensureQuery(): Promise<ClaudeQueryBinding | undefined> {
    if (this.query && this.inbox) return { query: this.query, inbox: this.inbox }
    if (this._closing) return undefined
    if (!this.recreateQuery) {
      throw new Error('Claude Query recreation is unavailable after interrupt')
    }

    const creation = this.queryCreation ?? this.recreateQuery()
    this.queryCreation = creation
    try {
      const binding = await creation
      if (this._closing) {
        binding.inbox.close()
        await this.closeQuery(binding.query, undefined)
        return undefined
      }
      this.query = binding.query
      this.inbox = binding.inbox
      this.wakeQueryWaiters()
      return binding
    } finally {
      if (this.queryCreation === creation) this.queryCreation = undefined
    }
  }

  private async waitForQuery(): Promise<ClaudeQueryBinding | undefined> {
    while (true) {
      if (this.query && this.inbox) return { query: this.query, inbox: this.inbox }
      if (this._closing) return undefined
      await new Promise<void>((resolve) => this.queryReadyWaiters.add(resolve))
    }
  }

  private wakeQueryWaiters(): void {
    for (const resolve of this.queryReadyWaiters) resolve()
    this.queryReadyWaiters.clear()
  }

  private closeQuery(query: Query, streamError: unknown): Promise<void> {
    let closePromise = this.queryClosePromises.get(query)
    if (!closePromise) {
      closePromise = closeClaudeQuery(query, streamError)
      this.queryClosePromises.set(query, closePromise)
    }
    return closePromise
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
