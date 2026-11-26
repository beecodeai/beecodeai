/**
 * ClaudeRuntimeSession — IRuntimeSession 的 Claude SDK 实现
 *
 * push→pull 桥接：InputInbox 暴露为 AsyncIterable 喂给 SDK query()，
 * SDK 的 detached streamInput() 从 inbox drain → write stdin。
 * prompt() 往 inbox push 即可，mid-turn 注入由 SDK 原生 stdin 常开保证。
 */

import type { Query, SDKMessage, SDKUserMessage } from '@anthropic-ai/claude-agent-sdk'
import { parseModelWithContextWindow } from '../../services/model-utils'
import type { SessionStatus } from '../../session/sdk-adapter'
import type {
  InterruptOutcome,
  IRuntimeSession,
  PromptResult,
  RuntimeContextUsageResult,
  RuntimeInput,
} from '../interface'
import type { InputInbox } from '../shared/input-inbox'
import { inputConsumedOutput, turnStartedOutput } from '../shared/turn-started'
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
  /** 模型名声明的上下文窗口（如 `[1m]` 解析出的 1M）；缺省表示未声明。 */
  declaredContextWindow?: number
  query: Query
  inbox: InputInbox<SDKUserMessage>
  recreateQuery?: () => Promise<ClaudeQueryBinding>
}

type AssistantMessage = SDKMessage & {
  type: 'assistant'
  message: {
    id?: string
    content?: unknown[]
    [key: string]: unknown
  }
}

function blockIdentityMatches(left: unknown, right: unknown): boolean {
  if (!left || !right || typeof left !== 'object' || typeof right !== 'object') return false
  const leftBlock = left as { type?: unknown; id?: unknown }
  const rightBlock = right as { type?: unknown; id?: unknown }
  if (leftBlock.type !== rightBlock.type) return false
  if (leftBlock.type === 'tool_use') return leftBlock.id === rightBlock.id
  return true
}

/**
 * Claude SDK may reuse one assistant message id for either cumulative snapshots or
 * consecutive content blocks. Keep the newest snapshot when it covers the prior
 * blocks; otherwise append the newly delivered blocks in their original order.
 */
function mergeAssistantMessage(previous: SDKMessage, next: SDKMessage): SDKMessage {
  const previousAssistant = previous as AssistantMessage
  const nextAssistant = next as AssistantMessage
  const previousContent = previousAssistant.message.content ?? []
  const nextContent = nextAssistant.message.content ?? []

  const nextCoversPrevious =
    nextContent.length >= previousContent.length &&
    previousContent.every((block, index) => blockIdentityMatches(block, nextContent[index]))
  if (nextCoversPrevious) return next

  return {
    ...nextAssistant,
    message: {
      ...nextAssistant.message,
      content: [...previousContent, ...nextContent],
    },
  } as SDKMessage
}

export class ClaudeRuntimeSession implements IRuntimeSession {
  readonly sessionId: number
  readonly runtimeSessionId: string
  private query: Query | undefined
  private inbox: InputInbox<SDKUserMessage> | undefined
  private queryCreation: Promise<ClaudeQueryBinding> | undefined
  private readonly queryReadyWaiters = new Set<() => void>()
  private readonly recreateQuery: (() => Promise<ClaudeQueryBinding>) | undefined
  private readonly declaredContextWindow: number | undefined
  private _status: SessionStatus = 'idle'
  private _lastTurnAt: number | undefined
  private _closing = false
  private _interrupting = false
  /** 生命周期信号（TurnStarted / InputConsumed）暂存，随 messages() 就近产出。 */
  private readonly lifecycleQueue: Array<import('../../runtime/interface').RuntimeOutput> = []
  private lifecyclePull: (() => void) | null = null
  private readonly queryClosePromises = new WeakMap<Query, Promise<void>>()

  constructor(init: ClaudeSessionInit) {
    this.sessionId = init.sessionId
    this.runtimeSessionId = init.runtimeSessionId
    this.query = init.query
    this.inbox = init.inbox
    this.recreateQuery = init.recreateQuery
    this.declaredContextWindow = init.declaredContextWindow
  }

  get status(): SessionStatus {
    return this._status
  }

  get lastTurnStartedAt(): number | undefined {
    return this._lastTurnAt
  }

  private enqueueLifecycle(output: import('../../runtime/interface').RuntimeOutput): void {
    this.lifecycleQueue.push(output)
    const pull = this.lifecyclePull
    this.lifecyclePull = null
    pull?.()
  }

  private nextLifecycle(): Promise<void> {
    if (this.lifecycleQueue.length > 0) return Promise.resolve()
    return new Promise<void>((resolve) => {
      this.lifecyclePull = resolve
    })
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
    // busy 输入使用 SDK 的 priority:'next'：保留当前 turn 的工具和推理，
    // 并让新输入按 Claude 原生 queued-command 语义进入同一 logical turn。
    // idle 首条输入不设置 priority，shouldQuery 也不设置，交给 SDK 默认行为。
    await binding.inbox.push({
      type: 'user',
      message: { role: 'user', content: input.text },
      parent_tool_use_id: null,
      ...(!wasIdle && { priority: 'next' as const }),
    } as unknown as SDKUserMessage)

    // 立即置状态为非 idle，确保连续 prompt() 在首输出前到达时也能正确处理
    if (this._status === 'idle') {
      this._status = 'turn-running'
      this._lastTurnAt = Date.now()
      this.enqueueLifecycle(turnStartedOutput())
    }
    // 注入当前 turn 或起新 turn，两种都按输入回执。
    this.enqueueLifecycle(inputConsumedOutput(input.inputId))

    return { disposition: 'accepted' }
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
      let pendingAssistantRaw: SDKMessage | undefined
      const flushPendingAssistant = ():
        | import('../../runtime/interface').RuntimeOutput
        | undefined => {
        if (!pendingAssistant || !pendingAssistantRaw) return undefined
        const output = normalizeClaudeMessage(pendingAssistant)
        pendingAssistant = undefined
        const raw = pendingAssistantRaw
        pendingAssistantRaw = undefined
        return { ...output, raw }
      }
      try {
        const queryIterator = activeQuery[Symbol.asyncIterator]()
        let pendingNext: Promise<IteratorResult<SDKMessage>> | null = null
        while (true) {
          // 生命周期信号（TurnStarted / InputConsumed）优先就近产出，不等 SDK 下一条消息。
          while (this.lifecycleQueue.length > 0) {
            yield this.lifecycleQueue.shift()!
          }
          // 关键：queryIterator.next() 必须只保留一个 in-flight promise；
          // 生命周期信号赢得 race 时不能丢弃尚未解析的 next 结果。
          if (!pendingNext) pendingNext = queryIterator.next()
          const raced = await Promise.race([
            pendingNext.then((r) => ({ kind: 'msg' as const, r })),
            this.nextLifecycle().then(() => ({ kind: 'lifecycle' as const })),
          ])
          if (raced.kind === 'lifecycle') continue
          pendingNext = null
          const { done } = raced.r
          if (done) break
          const msg = raced.r.value as SDKMessage
          const m = msg as { type: string; subtype?: string; message?: { id?: string } }
          const assistantId = m.type === 'assistant' ? m.message?.id : undefined
          if (assistantId) {
            const pendingId = (
              pendingAssistant as unknown as { message?: { id?: string } } | undefined
            )?.message?.id
            if (pendingAssistant) {
              if (pendingId === assistantId) {
                yield {
                  raw: pendingAssistantRaw,
                  normalized: [],
                  rawContentType: 'delta_chunk',
                }
                pendingAssistant = mergeAssistantMessage(pendingAssistant, msg)
              } else {
                const output = flushPendingAssistant()
                if (output) yield output
                pendingAssistant = msg
              }
            } else {
              pendingAssistant = msg
            }
            pendingAssistantRaw = msg
            continue
          }
          if (pendingAssistant && m.type === 'system' && m.subtype === 'status') {
            yield normalizeClaudeMessage(msg)
            continue
          }
          if (pendingAssistant) {
            const output = flushPendingAssistant()
            if (output) yield output
          }
          if (this._interrupting && m.type === 'result') {
            interrupted = true
            interruptionRaw = msg
            // 复刻 `for await` 的 abrupt-exit 语义：退出迭代时调用 iterator.return()。
            try {
              await queryIterator.return?.(undefined)
            } catch {
              // output consumer owns the authoritative stream error
            }
            this.queryClosePromises.set(activeQuery, Promise.resolve())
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
            try {
              await queryIterator.return?.(undefined)
            } catch {
              // output consumer owns the authoritative stream error
            }
            this.queryClosePromises.set(activeQuery, Promise.resolve())
            return
          }
        }
        if (pendingAssistant) {
          const output = flushPendingAssistant()
          if (output) yield output
        }
        interrupted = this._interrupting
      } catch (error) {
        if (pendingAssistant) {
          const output = flushPendingAssistant()
          if (output) yield output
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

  async interrupt(): Promise<InterruptOutcome> {
    if (this._status !== 'turn-running' || this._interrupting) return { settled: true }
    this._interrupting = true
    try {
      await this.query?.interrupt()
    } catch {
      // SDK 端 interrupt 抛错时忽略
    }
    return { settled: true }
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
      // Claude Code reports the auto-compact window (model window × configured
      // percent + compaction buffer), not the model window itself.  The product
      // shows the model window declared in the Agent config (the same number the
      // Agent form and the compaction threshold are based on), so decimal places
      // in the usage bar match what users configured.  Compaction still happens
      // at the configured percentage; that is an engine detail, not the window.
      const declaredWindow = this.declaredContextWindow
      const maxTokens =
        declaredWindow !== undefined && declaredWindow > 0 ? declaredWindow : usage.maxTokens
      const percentage =
        declaredWindow !== undefined && declaredWindow > 0
          ? Math.min(Math.max((usage.totalTokens / declaredWindow) * 100, 0), 100)
          : usage.percentage
      // Passing the [1m] suffix makes the engine report the canonical model id
      // with the product suffix attached; show the canonical id like other runtimes.
      const model = usage.model
        ? (parseModelWithContextWindow(usage.model)?.clean ?? usage.model)
        : usage.model
      return {
        status: 'available',
        level: 'full',
        usage: {
          totalTokens: usage.totalTokens,
          maxTokens,
          percentage,
          rawMaxTokens: maxTokens,
          categories: usage.categories,
          gridRows: usage.gridRows,
          model,
          source: 'claude.sdk.getContextUsage',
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
