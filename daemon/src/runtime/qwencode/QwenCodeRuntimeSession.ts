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

/** QwenCodeRuntimeSession 初始化参数 */
export interface QwenCodeSessionInit {
  sessionId: string
  runtimeSessionId?: string
  query: Query
  inbox?: InputInbox<QwenSDKUserMessage>
}

export class QwenCodeRuntimeSession implements IRuntimeSession {
  readonly sessionId: string
  readonly runtimeSessionId: string
  private readonly query: Query
  private readonly inbox: InputInbox<QwenSDKUserMessage>
  private _closing = false
  private _dead = false
  private closePromise: Promise<void> | undefined

  constructor(init: QwenCodeSessionInit) {
    this.sessionId = init.sessionId
    this.runtimeSessionId = init.runtimeSessionId ?? init.sessionId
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

    return { disposition: 'started-turn' }
  }

  // ─── IRuntimeSession: messages() ──────────────────────────────

  async *messages(): AsyncGenerator<import('../../runtime/interface').RuntimeOutput> {
    for await (const msg of this.query) {
      const qmsg = msg

      // Internal telemetry / lifecycle events: keep raw for auditing,
      // skip normalized — they are never user-visible content.
      // Note: system/init is kept — it marks turn boundaries and carries
      // model/tools/permission context.
      const m = qmsg as { type?: string; subtype?: string }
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
