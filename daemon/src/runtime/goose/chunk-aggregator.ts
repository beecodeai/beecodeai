/**
 * Chunk 聚合器 — 将 Goose 逐 token 的 session/update 事件合并为完整消息
 *
 * Goose ACP 的 agent_message_chunk / agent_thought_chunk 以逐 token 粒度推送。
 * Goose 已通过 _meta.goose.messageId 标记同一条消息的多个 chunk（PR #8788）。
 *
 * 聚合策略：
 * - 优先按 _meta.goose.messageId 聚合同一条消息
 * - messageId 缺失时按连续同类型 chunk 聚合
 * - 非 text/thinking 事件（tool_call / plan 等）前自动 flush
 * - flush() 产出 1 条完整 message（text 或 thinking），而非逐 token 碎片
 *
 * GooseRuntimeSession 和 history.ts 共用此模块。
 */

import type { RuntimeMessage } from '../types'
import type { GooseSessionUpdate } from './converter'
import { convertSessionUpdate } from './converter'

/**
 * 聚合后的消息结果。
 * startTurn() 返回一个 Aggregator 实例，put() 喂入原始 update，
 * flush() 产出当前缓冲的完整 text/thinking + 所有非 chunk 事件，
 * 最后调用 done() 产出缓冲残留 + result/interrupted/error。
 */
export class ChunkAggregator {
  /** 当前缓冲的 messageId（_meta.goose.messageId），null 表示无 messageId */
  private _currentMessageId: string | null = null
  /** 当前缓冲的类型：'text' | 'thinking' | null（无缓冲） */
  private _currentKind: 'text' | 'thinking' | null = null
  /** 缓冲累积的文本内容 */
  private _buffer = ''

  /** 产出完整的 RuntimeMessage 数组（含缓冲 flush） */
  private _output: RuntimeMessage[] = []

  /**
   * 喂入一个原始的 session/update 事件。
   * text/thinking chunk 会被累积；其他事件先 flush 再直接产出。
   */
  put(update: GooseSessionUpdate): void {
    const sessionUpdate = update.sessionUpdate as string | undefined

    if (sessionUpdate === 'agent_message_chunk' || sessionUpdate === 'agent_thought_chunk') {
      const content = update.content as Record<string, unknown> | undefined
      if (content?.type !== 'text' || typeof content.text !== 'string') return

      const kind: 'text' | 'thinking' =
        sessionUpdate === 'agent_thought_chunk' ? 'thinking' : 'text'
      const messageId =
        (content._meta as Record<string, unknown> | undefined)?.goose &&
        typeof (content._meta as Record<string, unknown>).goose === 'object'
          ? (((content._meta as Record<string, unknown>).goose as Record<string, unknown>)
              ?.messageId as string | undefined)
          : undefined

      // Same messageId and same kind → continue accumulating
      if (messageId && this._currentMessageId === messageId && this._currentKind === kind) {
        this._buffer += content.text
        return
      }

      // Same kind, no messageId → fallback: accumulate by consecutive type
      if (!messageId && this._currentKind === kind) {
        this._buffer += content.text
        return
      }

      // Different messageId or kind → flush old, start new
      this._flushBuffer()
      this._currentMessageId = messageId ?? null
      this._currentKind = kind
      this._buffer = content.text
      return
    }

    // Non-chunk event: flush buffer first, then emit the event itself
    this._flushBuffer()
    this._currentMessageId = null
    this._currentKind = null

    if (
      sessionUpdate === 'tool_call' ||
      sessionUpdate === 'tool_call_update' ||
      sessionUpdate === 'plan' ||
      sessionUpdate === 'user_message_chunk'
    ) {
      const msgs = convertSessionUpdate(update)
      this._output.push(...msgs)
    }
  }

  /**
   * 手动 flush 当前缓冲的 chunk 为一个完整 message。
   * 通常在 prompt 结果到达前调用，确保上次的 text/thinking 被产出。
   */
  flush(): void {
    this._flushBuffer()
    this._currentMessageId = null
    this._currentKind = null
  }

  /**
   * 取出所有已产出的 RuntimeMessage（含 flush 后的缓冲）。
   * 调用后清空内部状态。
   */
  drain(): RuntimeMessage[] {
    this._flushBuffer()
    this._currentMessageId = null
    this._currentKind = null
    const result = this._output
    this._output = []
    return result
  }

  private _flushBuffer(): void {
    if (this._buffer) {
      this._output.push({
        type: this._currentKind === 'thinking' ? 'thinking' : 'text',
        content: this._buffer,
      })
      this._buffer = ''
    }
  }
}
