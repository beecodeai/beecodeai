/**
 * Chunk 聚合器 — Goose delta → RuntimeOutput (v4.3 带回 raw capture)
 *
 * put(): 喂入 session/update 事件，text/thinking 累积，非 chunk 转到 output
 * takeReady(): 取出非 chunk 事件的 RuntimeMessage[]（用于 polling 消费）
 * takeRawChunk(): 取出单个原始 delta_chunk 事件（逐帧 raw-only yield）
 * flushAndDrain(): flush 缓冲，返回聚合后的 RuntimeOutput（aggregated_text raw + 1 normalized sdk_message）
 *                  以及非 text/thinking 的附加 normalized 消息
 */

import type { SDKMessage } from '@anthropic-ai/claude-agent-sdk'
import type { RuntimeMessage } from '../types'
import { toSDKMessage } from '../types'
import type { GooseSessionUpdate } from './converter'
import { convertSessionUpdate } from './converter'

export interface FlushResult {
  /** 聚合输出：aggregated_text raw + normalized sdk_message（可能 null 若无聚合内容） */
  aggregated: { raw: unknown; normalized: [SDKMessage] } | null
  /** flush 产生的附加 normalized（tool_call/tool_result 等非 delta 事件 + 剩余的 thinking/text 分片） */
  extras: SDKMessage[]
}

export class ChunkAggregator {
  private _currentMessageId: string | null = null
  private _currentKind: 'text' | 'thinking' | null = null
  private _buffer = ''
  private _output: RuntimeMessage[] = []
  private _rawChunks: GooseSessionUpdate[] = []
  private _chunkCount = 0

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

      this._rawChunks.push(update)
      this._chunkCount++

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

  /** 取出单个原始 delta_chunk 事件（逐帧 raw-only） */
  takeRawChunk(): GooseSessionUpdate | null {
    return this._rawChunks.shift() ?? null
  }

  /**
   * flush 缓冲，返回聚合输出 + 附加消息。
   * 聚合输出：aggregated_text raw + 1 条 normalized sdk_message
   */
  flushAndDrain(): FlushResult {
    this._flushBufferToOutput()
    const mid = this._currentMessageId
    const count = this._chunkCount
    this._currentMessageId = null
    this._currentKind = null
    this._rawChunks = []
    this._chunkCount = 0

    const msgs = this._output
    this._output = []

    // No aggregated content → return null
    if (msgs.length === 0 && count === 0) {
      return { aggregated: null, extras: [] }
    }

    // 聚合所有 flush 产生的消息为 extras
    const extras: SDKMessage[] = msgs.map(toSDKMessage)

    // 构造 aggregated_text raw（N 条 delta → 1 条 aggregated）
    // 取第一条 extras 作为 normalized，其余保留在 extras
    const first = extras.shift()
    if (!first) {
      return { aggregated: null, extras }
    }

    const aggregated = {
      type: 'aggregated_text' as const,
      messageId: mid,
      kind: 'text',
      chunkCount: count,
      reason: 'flush',
    }

    return {
      aggregated: {
        raw: aggregated,
        normalized: [first] as [SDKMessage],
      } as FlushResult['aggregated'],
      extras,
    }
  }

  private _flushBufferToOutput(): void {
    if (this._buffer) {
      this._output.push({
        type: this._currentKind === 'thinking' ? 'thinking' : 'text',
        content: this._buffer,
      })
      this._buffer = ''
    }
  }

  /**
   * 返回 takeReady 对应的 chunk 元数据。
   * 调用 takeReady() 后立即取此值可获得该批 text/thinking 的 delta 累积计数。
   */
  lastBatchMeta(): { chunkCount: number; messageId: string | null } {
    return { chunkCount: this._chunkCount, messageId: this._currentMessageId }
  }
}

function extractMessageId(update: GooseSessionUpdate): string | undefined {
  const meta = update._meta as Record<string, unknown> | undefined
  if (!meta?.goose || typeof meta.goose !== 'object') return undefined
  return (meta.goose as Record<string, unknown>)?.messageId as string | undefined
}
