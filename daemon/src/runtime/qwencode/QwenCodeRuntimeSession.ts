/**
 * QwenCodeRuntimeSession — IRuntimeSession 的 Qwen Code SDK 实现
 *
 * push→pull 桥接：InputInbox 暴露为 AsyncIterable 喂给 SDK query()，
 * SDK 的 detached streamInput() 从 inbox drain → write stdin。
 * prompt() 往 inbox push 即可。
 */

import type { SDKMessage } from '@anthropic-ai/claude-agent-sdk'
import type {
  Query,
  SDKMessage as QwenSDKMessage,
  SDKUserMessage as QwenSDKUserMessage,
} from '@qwen-code/sdk'
import type {
  InterruptOutcome,
  IRuntimeSession,
  PromptResult,
  RuntimeContextUsageResult,
  RuntimeInput,
  RuntimeOutput,
} from '../interface'
import { InputInbox } from '../shared/input-inbox'
import { inputConsumedOutput, turnStartedOutput } from '../shared/turn-started'
import { toSDKMessage } from '../types'

/** QwenCodeRuntimeSession 初始化参数 */
export interface QwenCodeSessionInit {
  sessionId: number
  runtimeSessionId: string
  query: Query
  inbox?: InputInbox<QwenSDKUserMessage>
}

export class QwenCodeRuntimeSession implements IRuntimeSession {
  readonly sessionId: number
  readonly runtimeSessionId: string
  private readonly query: Query
  private readonly inbox: InputInbox<QwenSDKUserMessage>
  private _closing = false
  private _dead = false
  private interruptedResultPending = false
  private closePromise: Promise<void> | undefined
  /** prompt() 受理即产的生命周期信号；messages() 不等下一条 SDK 消息就就近 yield。 */
  private readonly lifecycleQueue: RuntimeOutput[] = []
  private lifecyclePull: (() => void) | null = null
  private lifecycleClosed = false

  constructor(init: QwenCodeSessionInit) {
    this.sessionId = init.sessionId
    this.runtimeSessionId = init.runtimeSessionId
    this.query = init.query
    this.inbox = init.inbox ?? new InputInbox<QwenSDKUserMessage>()
  }

  // ─── IRuntimeSession: prompt() ────────────────────────────────

  async prompt(input: RuntimeInput): Promise<PromptResult> {
    if (this._dead) {
      return { disposition: 'dropped', reason: 'session-dead' }
    }
    if (this._closing) {
      return { disposition: 'dropped', reason: 'session-closing' }
    }

    const accepted = await this.inbox.push({
      type: 'user',
      session_id: this.runtimeSessionId,
      message: { role: 'user', content: input.text },
      parent_tool_use_id: null,
    } as QwenSDKUserMessage)

    if (!accepted) {
      return { disposition: 'dropped', reason: 'session-closing' }
    }
    // 受理即回执：SDK 的 streamInput 已接手这条输入（写 CLI stdin）。
    // turn 边界仍由 messages() 的 system/init 产出 TurnStarted（turnId 需要它）。
    this.enqueueLifecycle(inputConsumedOutput(input.inputId))

    return { disposition: 'accepted' }
  }

  // ─── 生命周期信号队列（prompt 产 → messages 就近 yield）─────────

  private enqueueLifecycle(output: RuntimeOutput): void {
    if (this.lifecycleClosed) return
    // 必须先入队再唤醒：messages() 平时 parked 在 race 上（lifecyclePull 已注册），
    // 若走 pull 分支而不入队，信号会在循环顶部被 drain 空队列时丢失。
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

  // ─── IRuntimeSession: messages() ──────────────────────────────

  async *messages(): AsyncGenerator<RuntimeOutput> {
    const iterator = this.query[Symbol.asyncIterator]()
    let pendingNext: Promise<IteratorResult<QwenSDKMessage>> | null = null
    while (true) {
      // prompt() 产的生命周期信号优先就近产出，不等 SDK 下一条消息。
      while (this.lifecycleQueue.length > 0) {
        yield this.lifecycleQueue.shift()!
      }
      // 关键：iterator.next() 只保留一个 in-flight promise；生命周期信号赢得 race
      // 时不能丢弃尚未解析的 next 结果。
      if (pendingNext === null) pendingNext = iterator.next()
      const next = pendingNext
      let raced: { kind: 'message'; result: IteratorResult<QwenSDKMessage> } | { kind: 'lifecycle' }
      try {
        raced = await Promise.race([
          next.then((result) => ({ kind: 'message' as const, result })),
          this.nextLifecycle().then(() => ({ kind: 'lifecycle' as const })),
        ])
      } catch (error) {
        // 主动 close 会向 CLI 发 SIGTERM，SDK 的 transport 收尾会把这次正常终止当异常抛出。
        // Worker 进程边界才是最终清理 owner：只在主动关闭时结束迭代；非关闭期的 CLI
        // 崩溃继续上抛，不掩盖真实故障。
        if (this._closing) return
        throw error
      }
      if (raced.kind === 'lifecycle') continue
      pendingNext = null
      if (raced.result.done) break
      const qmsg = raced.result.value

      if (this.consumeInterruptedResult(qmsg)) {
        yield {
          raw: qmsg,
          normalized: [toSDKMessage({ type: 'interrupted' })],
          rawContentType: 'sdk_message',
        }
        continue
      }

      // Internal telemetry / lifecycle events: keep raw for auditing,
      // skip normalized — they are never user-visible content.
      // system/init 只标 turn 边界（turnId 用它分配），不再承担输入回执。
      const m = qmsg as { type?: string; subtype?: string }
      if (m.type === 'system' && m.subtype === 'init') {
        yield turnStartedOutput()
      }
      if (m.type === 'system') {
        if (m.subtype === 'thinking_tokens') {
          yield { raw: qmsg, normalized: [], rawContentType: 'sdk_message' }
          continue
        }
        // task_started / task_notification: redundant with ToolUseBlock + user.tool_result
        if (m.subtype === 'task_started' || m.subtype === 'task_notification') {
          yield { raw: qmsg, normalized: [], rawContentType: 'sdk_message' }
          continue
        }
        // 上下文压缩完成：归一成稳定 subtype（与 claude/codebuddy 同一口径），
        // 供 daemon 计数与 App 的可读标记使用。raw 保留完整 SDK 消息。
        if (m.subtype === 'compact_boundary') {
          yield {
            raw: qmsg,
            normalized: [
              { type: 'system', subtype: 'context_compaction' } as unknown as SDKMessage,
            ],
            rawContentType: 'sdk_message',
          }
          continue
        }
      }

      yield {
        raw: qmsg,
        normalized: [qmsg as unknown as SDKMessage],
        rawContentType: 'sdk_message',
      }
    }
  }

  // ─── IRuntimeSession: interrupt / close ───────────────────────

  async interrupt(): Promise<InterruptOutcome> {
    try {
      await this.query.interrupt()
      this.interruptedResultPending = true
    } catch {
      // SDK 端 interrupt 抛错时忽略
    }
    return { settled: true }
  }

  close(): Promise<void> {
    if (!this.closePromise) {
      this._closing = true
      this.lifecycleClosed = true
      this.lifecyclePull?.()
      this.lifecyclePull = null
      this.inbox.close()
      this.closePromise = Promise.resolve().then(() => this.query.close())
    }
    return this.closePromise
  }

  /** 获取当前上下文窗口用量 */
  async getContextUsage(): Promise<RuntimeContextUsageResult> {
    try {
      const usage = await this.query.getContextUsage()
      if (!usage) {
        return {
          status: 'unavailable',
          reason: 'no_data',
          message: 'Qwen Code SDK getContextUsage() 返回空数据。',
        }
      }
      return mapQwenUsage(usage)
    } catch {
      return {
        status: 'unavailable',
        reason: 'no_data',
        message: 'Qwen Code SDK getContextUsage() 调用失败。',
      }
    }
  }

  private consumeInterruptedResult(message: unknown): boolean {
    if (!this.interruptedResultPending || typeof message !== 'object' || message === null) {
      return false
    }
    const result = message as {
      type?: unknown
      subtype?: unknown
      is_error?: unknown
      error?: { message?: unknown }
    }
    if (result.type !== 'result') return false
    this.interruptedResultPending = false
    return (
      result.subtype === 'error_during_execution' &&
      result.is_error === true &&
      result.error?.message === 'Operation cancelled.'
    )
  }
}

// ─── helpers ──────────────────────────────────────────────────────────

function safeNumber(v: unknown): number {
  if (typeof v === 'number' && !Number.isNaN(v)) return v
  return 0
}

function safeStr(v: unknown): string {
  return typeof v === 'string' ? v : ''
}

function mapQwenUsage(raw: Record<string, unknown>): RuntimeContextUsageResult {
  const totalTokens = safeNumber(raw.totalTokens)
  const maxTokens = safeNumber(raw.maxTokens ?? raw.contextWindowSize)
  const percentage = safeNumber(
    raw.percentage ?? (maxTokens > 0 ? (totalTokens / maxTokens) * 100 : 0),
  )
  const model = safeStr(raw.model ?? raw.modelName)

  return {
    status: 'available',
    level: 'full',
    usage: {
      totalTokens,
      maxTokens,
      rawMaxTokens: maxTokens,
      percentage,
      model,
      source: 'qwencode.getContextUsage',
    },
  }
}
