/**
 * Chunk 聚合器 — Goose delta → RuntimeOutput (v4.3)
 *
 * 每位 output 都带 meta（chunkCount/messageId），解决 messageId 在 flush 后丢失的问题。
 */
import type { SDKMessage } from '@anthropic-ai/claude-agent-sdk'
import type { RuntimeMessage } from '../types'
import { toSDKMessage } from '../types'
import type { GooseSessionUpdate } from './converter'
import { convertSessionUpdate } from './converter'

export interface OutputMeta {
  chunkCount: number
  messageId: string | null
}

export interface BatchItem {
  message: RuntimeMessage
  meta: OutputMeta
  raw?: GooseSessionUpdate
  /** true for text/thinking (delta-aggregated), false for non-delta events */
  isDelta: boolean
}

/** Single ordered flush output — preserves arrival order */
export interface FlushOutput {
  msg: SDKMessage
  raw: unknown
  rawContentType: 'aggregated_text' | 'durable_event'
}

/** No more aggregated+extras dual channel — single ordered array */
export type FlushResult = { outputs: FlushOutput[] }

export class ChunkAggregator {
  private _currentMessageId: string | null = null
  private _currentKind: 'text' | 'thinking' | null = null
  private _buffer = ''
  private _output: BatchItem[] = []
  private _rawChunks: GooseSessionUpdate[] = []
  private _chunkCount = 0

  put(update: GooseSessionUpdate): void {
    const sessionUpdate = update.sessionUpdate as string | undefined

    if (sessionUpdate === 'agent_message_chunk' || sessionUpdate === 'agent_thought_chunk') {
      const content = update.content as Record<string, unknown> | undefined
      if (content?.type !== 'text' || typeof content.text !== 'string') {
        this._flushBuffer()
        // Non-text delta chunks (image, tool_use fragments, etc.) go to raw-only
        // Reset aggregation state — non-text chunk interrupts the text sequence
        this._currentMessageId = null
        this._currentKind = null
        this._rawChunks.push(update)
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

      this._flushBuffer()
      this._currentMessageId = messageId ?? null
      this._currentKind = kind
      this._buffer = content.text
      return
    }

    this._flushBuffer()
    this._currentMessageId = null
    this._currentKind = null

    if (
      sessionUpdate === 'tool_call' ||
      sessionUpdate === 'tool_call_update' ||
      sessionUpdate === 'plan' ||
      sessionUpdate === 'user_message_chunk'
    ) {
      const rms = convertSessionUpdate(update)
      if (rms.length === 0) {
        this._rawChunks.push(update)
      }
      for (const rm of rms) {
        this._output.push({
          message: rm,
          meta: { chunkCount: this._chunkCount, messageId: null },
          raw: update,
          isDelta: false,
        })
      }
    } else {
      // Unknown sessionUpdate types (usage_update, status_change, etc.)
      // → raw-only, preserved in _rawChunks for auditability
      this._rawChunks.push(update)
    }
  }

  /** Return ready output items with per-item metadata */
  takeReady(): BatchItem[] {
    const result = this._output
    this._output = []
    return result
  }

  /** Return one raw delta chunk at a time */
  takeRawChunk(): GooseSessionUpdate | null {
    return this._rawChunks.shift() ?? null
  }

  flushAndDrain(): FlushResult {
    this._flushBuffer()
    this._currentMessageId = null
    this._currentKind = null
    this._chunkCount = 0

    const batches = this._output
    this._output = []

    const outputs: FlushOutput[] = batches.map((b) => {
      const msg = toSDKMessage(b.message)
      if (b.isDelta) {
        return {
          msg,
          rawContentType: 'aggregated_text' as const,
          raw: {
            type: 'aggregated_text' as const,
            messageId: b.meta.messageId,
            kind: b.message.type === 'thinking' ? 'thinking' : 'text',
            chunkCount: b.meta.chunkCount,
            reason: 'flush',
          },
        }
      }
      return { msg, raw: b.raw ?? b.message, rawContentType: 'durable_event' as const }
    })

    return { outputs }
  }

  private _flushBuffer(): void {
    if (!this._buffer) return
    const meta: OutputMeta = { chunkCount: this._chunkCount, messageId: this._currentMessageId }
    this._output.push({
      message: {
        type: this._currentKind === 'thinking' ? 'thinking' : 'text',
        content: this._buffer,
      },
      meta,
      isDelta: true,
    })
    this._buffer = ''
    // Reset per-batch chunk counter
    this._chunkCount = 0
  }
}

function extractMessageId(update: GooseSessionUpdate): string | undefined {
  const meta = update._meta as Record<string, unknown> | undefined
  if (!meta?.goose || typeof meta.goose !== 'object') return undefined
  return (meta.goose as Record<string, unknown>)?.messageId as string | undefined
}
