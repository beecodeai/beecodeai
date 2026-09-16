/**
 * QwenCodeRuntimeSession — IRuntimeSession 的 Qwen Code SDK 实现
 *
 * push→pull 桥接：InputInbox 暴露为 AsyncIterable 喂给 SDK query()，
 * SDK 的 detached streamInput() 从 inbox drain → write stdin。
 * prompt() 往 inbox push 即可。
 */

import type { SDKMessage } from '@anthropic-ai/claude-agent-sdk'
import type { Query, SDKUserMessage as QwenSDKUserMessage } from '@qwen-code/sdk'
import type {
  IRuntimeSession,
  PromptResult,
  RuntimeContextUsageResult,
  RuntimeInput,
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
  /** 已提交但尚未在 native turn 起点被消费的输入 id（FIFO，与 SDK 队列顺序一致）。 */
  private readonly pendingInputIds: string[] = []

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
    // SDK 会立即拉走并自行排队；真正的 native turn 起点在 messages() 的 system/init 处，
    // 届时按 FIFO 取 inputId 产 TurnStarted + InputConsumed（实测：两条输入 = 两个串行 turn）。
    this.pendingInputIds.push(input.inputId)

    return { disposition: 'accepted' }
  }

  // ─── IRuntimeSession: messages() ──────────────────────────────

  async *messages(): AsyncGenerator<import('../../runtime/interface').RuntimeOutput> {
    for await (const msg of this.query) {
      const qmsg = msg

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
      // Note: system/init is kept — it marks turn boundaries and carries
      // model/tools/permission context.
      const m = qmsg as { type?: string; subtype?: string }
      if (m.type === 'system' && m.subtype === 'init') {
        // native turn 起点：消费 FIFO 队首输入，产 TurnStarted + InputConsumed。
        const inputId = this.pendingInputIds.shift()
        if (inputId !== undefined) {
          yield turnStartedOutput()
          yield inputConsumedOutput(inputId)
        }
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
      }

      yield {
        raw: qmsg,
        normalized: [qmsg as unknown as SDKMessage],
        rawContentType: 'sdk_message',
      }
    }
  }

  // ─── IRuntimeSession: interrupt / close ───────────────────────

  async interrupt(): Promise<void> {
    try {
      await this.query.interrupt()
      this.interruptedResultPending = true
    } catch {
      // SDK 端 interrupt 抛错时忽略
    }
  }

  close(): Promise<void> {
    if (!this.closePromise) {
      this._closing = true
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
