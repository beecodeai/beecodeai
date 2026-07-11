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

export interface FlushResult {
  aggregated: { raw: unknown; normalized: [SDKMessage] } | null
  extras: SDKMessage[]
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
    const mid = this._currentMessageId
    const count = this._chunkCount
    this._currentMessageId = null
    this._currentKind = null
    this._rawChunks = []
    this._chunkCount = 0

    const batches = this._output
    this._output = []

    if (batches.length === 0 && count === 0) return { aggregated: null, extras: [] }

    // Separate text/thinking from non-delta batches
    const textBatches = batches.filter((b) => b.isDelta)
    const nonDeltaBatches = batches.filter((b) => !b.isDelta)

    // Non-delta go to extras
    const extras: SDKMessage[] = nonDeltaBatches.map((b) => toSDKMessage(b.message))

    // Text/thinking → aggregated_text
    if (textBatches.length === 0) {
      return { aggregated: null, extras }
    }

    const textMsgs = textBatches.map((b) => toSDKMessage(b.message))
    const first = textMsgs.shift()!
    extras.push(...textMsgs) // remaining text/thinking go to extras

    const aggregated = {
      type: 'aggregated_text' as const,
      messageId: mid,
      kind: 'text',
      chunkCount: count,
      reason: 'flush',
    }

    return {
      aggregated: { raw: aggregated, normalized: [first] } as FlushResult['aggregated'],
      extras,
    }
  }

  private _flushBuffer(): void {
    if (!this._buffer) return
    // Capture metadata BEFORE resetting _currentMessageId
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
  }
}

function extractMessageId(update: GooseSessionUpdate): string | undefined {
  const meta = update._meta as Record<string, unknown> | undefined
  if (!meta?.goose || typeof meta.goose !== 'object') return undefined
  return (meta.goose as Record<string, unknown>)?.messageId as string | undefined
}
