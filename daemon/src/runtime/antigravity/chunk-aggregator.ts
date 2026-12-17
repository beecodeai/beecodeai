import type { SDKMessage } from '@anthropic-ai/claude-agent-sdk'
import type { RawContentType } from '../../session/message-store/types'
import { toSDKMessage } from '../types'
import { type AntigravitySessionUpdate, convertSessionUpdate } from './converter'

export interface AntigravityAggregatorItem {
  raw: unknown
  msg?: SDKMessage
  rawContentType: RawContentType
}

export type AntigravityFlushReason = 'flush' | 'non_delta_flush'

/**
 * Antigravity ACP 的文本/思考增量聚合：
 * - 原始 chunk 立即作为 raw 输出保留；
 * - 同 messageId/kind 的文本聚合为一条最终 assistant 消息（在非增量事件前或 turn 终态时 flush）；
 * - 工具调用等持久事件先 flush 文本，保证顺序；未知更新保留 raw。
 */
export class AntigravityChunkAggregator {
  private buffer = ''
  private kind: 'text' | 'thinking' | null = null
  private messageId: string | null = null
  private chunkCount = 0

  put(update: AntigravitySessionUpdate): AntigravityAggregatorItem[] {
    const type = update.sessionUpdate
    if (type === 'agent_message_chunk' || type === 'agent_thought_chunk') {
      const content = update.content
      if (!isRecord(content) || content.type !== 'text' || typeof content.text !== 'string') {
        return [...this.flush('non_delta_flush'), { raw: update, rawContentType: 'delta_chunk' }]
      }
      const kind = type === 'agent_thought_chunk' ? 'thinking' : 'text'
      const messageId =
        typeof update.messageId === 'string' && update.messageId ? update.messageId : null
      const same =
        this.kind === kind &&
        (messageId === null || this.messageId === null || this.messageId === messageId)
      if (!same) {
        const flushed = this.flush('non_delta_flush')
        this.startBuffer(kind, messageId)
        this.buffer = content.text
        this.chunkCount = 1
        return [...flushed, { raw: update, rawContentType: 'delta_chunk' }]
      }
      this.buffer += content.text
      this.chunkCount++
      if (this.messageId === null && messageId !== null) this.messageId = messageId
      return [{ raw: update, rawContentType: 'delta_chunk' }]
    }

    const items = this.flush('non_delta_flush')
    const messages = convertSessionUpdate(update)
    if (messages.length === 0) {
      items.push({
        raw: update,
        rawContentType: type?.endsWith('_chunk') ? 'delta_chunk' : 'durable_event',
      })
      return items
    }
    for (const message of messages)
      items.push({ raw: update, msg: toSDKMessage(message), rawContentType: 'durable_event' })
    return items
  }

  flush(reason: AntigravityFlushReason = 'flush'): AntigravityAggregatorItem[] {
    if (!this.buffer || !this.kind) return []
    const meta = {
      type: 'aggregated_text',
      kind: this.kind,
      messageId: this.messageId,
      chunkCount: this.chunkCount,
      reason,
    }
    const item: AntigravityAggregatorItem = {
      raw: meta,
      msg: toSDKMessage({ type: this.kind, content: this.buffer }),
      rawContentType: 'aggregated_text',
    }
    this.buffer = ''
    this.kind = null
    this.messageId = null
    this.chunkCount = 0
    return [item]
  }

  private startBuffer(kind: 'text' | 'thinking', messageId: string | null): void {
    this.kind = kind
    this.messageId = messageId
    this.buffer = ''
    this.chunkCount = 0
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}
