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
  private _currentMessageId: string | null = null
  private _currentKind: 'text' | 'thinking' | null = null
  private _buffer = ''
  private _output: RuntimeMessage[] = []
  /** 累积的原始 delta_chunk 事件（逐帧保真） */
  private _rawChunks: GooseSessionUpdate[] = []

  put(update: GooseSessionUpdate): void {
    const sessionUpdate = update.sessionUpdate as string | undefined

    if (sessionUpdate === 'agent_message_chunk' || sessionUpdate === 'agent_thought_chunk') {
      const content = update.content as Record<string, unknown> | undefined
      if (content?.type !== 'text' || typeof content.text !== 'string') {
        this._flushBufferToOutput()
        return
      }

      const kind: 'text' | 'thinking' =
        sessionUpdate === 'agent_thought_chunk' ? 'thinking' : 'text'
      const messageId = extractMessageId(update)

      // Track raw chunk event
      this._rawChunks.push(update)

      if (messageId && this._currentMessageId === messageId && this._currentKind === kind) {
        this._buffer += content.text
        return
      }

      if (!messageId && this._currentKind === kind) {
        this._buffer += content.text
        return
      }

      this._flushBufferToOutput()
      this._currentMessageId = messageId ?? null
      this._currentKind = kind
      this._buffer = content.text
      return
    }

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

  takeReady(): RuntimeMessage[] {
    const result = this._output
    this._output = []
    return result
  }

  /** 取出并清空累积的原始 delta_chunk 事件 */
  takeRawChunks(): GooseSessionUpdate[] {
    const result = this._rawChunks
    this._rawChunks = []
    return result
  }

  /** flush 缓冲 + 返回 { messages, chunkCount, messageId } */
  flushAndDrain(): { messages: RuntimeMessage[]; chunkCount: number; messageId: string | null } {
    this._flushBufferToOutput()
    const mid = this._currentMessageId
    const count = this._rawChunks.length
    this._currentMessageId = null
    this._currentKind = null
    this._rawChunks = []
    const messages = this._output
    this._output = []
    return { messages, chunkCount: count, messageId: mid }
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

/** 从 update._meta.goose.messageId（顶层）提取 message ID */
function extractMessageId(update: GooseSessionUpdate): string | undefined {
  const meta = update._meta as Record<string, unknown> | undefined
  if (!meta?.goose || typeof meta.goose !== 'object') return undefined
  return (meta.goose as Record<string, unknown>)?.messageId as string | undefined
}
