/**
 * Chunk 聚合器 — 将 Goose 逐 token 的 session/update 事件合并为完整消息
 *
 * Goose ACP 的 agent_message_chunk / agent_thought_chunk 以逐 token 增量推送。
 * Goose 已通过 _meta.goose.messageId 标记同一条消息的多个 chunk（PR #8788）。
 *
 * 聚合策略：
 * - 优先按 _meta.goose.messageId 聚合同一条消息（增量 concat）
 * - messageId 缺失时按连续同类型 chunk 聚合
 * - 非 text/thinking 事件（tool_call / plan 等）前自动 flush 缓冲到 output
 * - takeReady(): 只取已完成的 output，不 flush 当前缓冲（防 20ms 轮询打碎）
 * - flushAndDrain(): turn 结束 / history load 完成时 flush 缓冲 + 返回全部
 *
 * GooseRuntimeSession 和 history.ts 共用此模块。
 */

import type { RuntimeMessage } from '../types'
import type { GooseSessionUpdate } from './converter'
import { convertSessionUpdate } from './converter'

export class ChunkAggregator {
  /** 当前缓冲的 messageId（_meta.goose.messageId），null 表示无 messageId */
  private _currentMessageId: string | null = null
  /** 当前缓冲的类型：'text' | 'thinking' | null（无缓冲） */
  private _currentKind: 'text' | 'thinking' | null = null
  /** 缓冲增量累积的文本 */
  private _buffer = ''
  /** 已完成的 RuntimeMessage（由边界事件或 flush 产生） */
  private _output: RuntimeMessage[] = []

  /**
   * 喂入一个原始的 session/update 事件。
   * text/thinking chunk 按 messageId + kind 累积；
   * 非 chunk 事件先 flush 缓冲到 output 再产出事件本身。
   */
  put(update: GooseSessionUpdate): void {
    const sessionUpdate = update.sessionUpdate as string | undefined

    if (sessionUpdate === 'agent_message_chunk' || sessionUpdate === 'agent_thought_chunk') {
      const content = update.content as Record<string, unknown> | undefined
      if (content?.type !== 'text' || typeof content.text !== 'string') return

      const kind: 'text' | 'thinking' =
        sessionUpdate === 'agent_thought_chunk' ? 'thinking' : 'text'
      const messageId = extractMessageId(update)

      // same messageId + same kind → concat
      if (messageId && this._currentMessageId === messageId && this._currentKind === kind) {
        this._buffer += content.text
        return
      }

      // same kind, no messageId → fallback concat
      if (!messageId && this._currentKind === kind) {
        this._buffer += content.text
        return
      }

      // boundary: flush old, start new
      this._flushBufferToOutput()
      this._currentMessageId = messageId ?? null
      this._currentKind = kind
      this._buffer = content.text
      return
    }

    // non-chunk event: flush buffer to output, then emit event
    this._flushBufferToOutput()
    this._currentMessageId = null
    this._currentKind = null

    if (
      sessionUpdate === 'tool_call' ||
      sessionUpdate === 'tool_call_update' ||
      sessionUpdate === 'plan' ||
      sessionUpdate === 'user_message_chunk'
    ) {
      this._output.push(...convertSessionUpdate(update))
    }
  }

  /**
   * 取出已完成的消息（非 chunk 事件产生的 output），不 flush 当前缓冲。
   * 用于 20ms 轮询中安全 drain 而不打断按 messageId 的聚合。
   */
  takeReady(): RuntimeMessage[] {
    const result = this._output
    this._output = []
    return result
  }

  /**
   * flush 当前缓冲到 output，然后返回全部消息。
   * 用于 turn 结束 / history load 完成时。
   */
  flushAndDrain(): RuntimeMessage[] {
    this._flushBufferToOutput()
    this._currentMessageId = null
    this._currentKind = null
    const result = this._output
    this._output = []
    return result
  }

  // ─── private ──────────────────────────────────────────────────────────

  private _flushBufferToOutput(): void {
    if (this._buffer) {
      this._output.push({
        type: this._currentKind === 'thinking' ? 'thinking' : 'text',
        content: this._buffer,
      })
      this._buffer = ''
    }
  }
}

/** 从 update.content._meta.goose.messageId 提取 message ID */
function extractMessageId(update: GooseSessionUpdate): string | undefined {
  const content = update.content as Record<string, unknown> | undefined
  if (!content) return undefined
  const meta = content._meta as Record<string, unknown> | undefined
  if (!meta?.goose || typeof meta.goose !== 'object') return undefined
  return (meta.goose as Record<string, unknown>)?.messageId as string | undefined
}
