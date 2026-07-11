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

/** A flushed item carrying message + optional raw fact */
export interface FlushItem {
  msg: SDKMessage
  raw?: GooseSessionUpdate
}

export interface FlushResult {
  aggregated: { raw: unknown; normalized: [SDKMessage] } | null
  extras: FlushItem[]
}

export class ChunkAggregator {
  private _currentMessageId: string | null = null
  private _currentKind: 'text' | 'thinking' | null = null
  private _buffer = ''
  private _output: BatchItem[] = []
  private _rawChunks: GooseSessionUpdate[] = []
  private _chunkCount = 0
  private _nonDeltaRaws: GooseSessionUpdate[] = []

  put(update: GooseSessionUpdate): void {
    const sessionUpdate = update.sessionUpdate as string | undefined

    if (sessionUpdate === 'agent_message_chunk' || sessionUpdate === 'agent_thought_chunk') {
      const content = update.content as Record<string, unknown> | undefined
      if (content?.type !== 'text' || typeof content.text !== 'string') {
        this._flushBuffer()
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
      this._nonDeltaRaws.push(update)
      const rms = convertSessionUpdate(update)
      for (const rm of rms) {
        this._output.push({
          message: rm,
          meta: { chunkCount: this._chunkCount, messageId: null },
          raw: update,
          isDelta: false,
        })
      }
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

  /** Return raw non-delta events captured alongside their converted messages */
  takeNonDeltaRaws(): GooseSessionUpdate[] {
    const result = this._nonDeltaRaws
    this._nonDeltaRaws = []
    return result
  }

  flushAndDrain(): FlushResult {
    this._flushBuffer()
    this._currentMessageId = null
    this._currentKind = null
    this._rawChunks = []
    this._chunkCount = 0

    const batches = this._output
    this._output = []

    if (batches.length === 0) return { aggregated: null, extras: [] }

    // Each text/thinking batch gets its own aggregated_text raw with per-batch meta.
    // Non-delta batches get their original update as raw.
    const extras: FlushItem[] = batches.map((b) => {
      if (b.isDelta) {
        return {
          msg: toSDKMessage(b.message),
          raw: {
            type: 'aggregated_text' as const,
            messageId: b.meta.messageId,
            kind: b.message.type === 'thinking' ? 'thinking' : 'text',
            chunkCount: b.meta.chunkCount,
            reason: 'flush',
          },
        }
      }
      return { msg: toSDKMessage(b.message), raw: b.raw }
    })

    // First text/thinking batch becomes the primary aggregated output
    const firstDeltaIdx = batches.findIndex((b) => b.isDelta)
    if (firstDeltaIdx < 0) return { aggregated: null, extras }

    const firstDelta = batches[firstDeltaIdx]
    const firstMsg = toSDKMessage(firstDelta.message)

    // Exclude firstDelta from extras to prevent double-write
    const filteredExtras = extras.filter((_, i) => i !== firstDeltaIdx)

    return {
      aggregated: {
        raw: {
          type: 'aggregated_text' as const,
          messageId: firstDelta.meta.messageId,
          kind: firstDelta.message.type === 'thinking' ? 'thinking' : 'text',
          chunkCount: firstDelta.meta.chunkCount,
          reason: 'flush',
        },
        normalized: [firstMsg],
      } as FlushResult['aggregated'],
      extras: filteredExtras,
    }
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
