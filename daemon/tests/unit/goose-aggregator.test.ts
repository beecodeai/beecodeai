/**
 * Goose ChunkAggregator 单元测试 (v4.3)
 *
 * 验证 BatchItem metadata binding + delta raw-only + aggregated_text。
 */
import { describe, expect, it } from 'vitest'
import { ChunkAggregator } from '../../src/runtime/goose/chunk-aggregator'
import type { GooseSessionUpdate } from '../../src/runtime/goose/converter'

function deltaChunk(
  text: string,
  kind: 'agent_message_chunk' | 'agent_thought_chunk' = 'agent_message_chunk',
): GooseSessionUpdate {
  return { sessionUpdate: kind, content: { type: 'text', text } }
}

function deltaWithMeta(text: string, messageId: string): GooseSessionUpdate {
  return {
    sessionUpdate: 'agent_message_chunk',
    content: { type: 'text', text },
    _meta: { goose: { messageId } },
  }
}

describe('ChunkAggregator (v4.3)', () => {
  it('tracks raw chunks per delta via takeRawChunk', () => {
    const a = new ChunkAggregator()
    a.put(deltaChunk('hello '))
    a.put(deltaChunk('world'))
    expect(a.takeRawChunk()).toBeDefined()
    expect(a.takeRawChunk()).toBeDefined()
    expect(a.takeRawChunk()).toBeNull()
  })

  it('flushAndDrain returns aggregated: null when no content', () => {
    const a = new ChunkAggregator()
    expect(a.flushAndDrain().aggregated).toBeNull()
  })

  it('flushAndDrain returns aggregated_text raw with chunkCount', () => {
    const a = new ChunkAggregator()
    a.put(deltaChunk('hello '))
    a.put(deltaChunk('world'))
    const r = a.flushAndDrain()
    expect(r.aggregated).not.toBeNull()
    expect(r.aggregated!.raw).toMatchObject({ type: 'aggregated_text', chunkCount: 2 })
    expect(r.aggregated!.normalized).toHaveLength(1)
  })

  it('takeReady items carry per-item meta with messageId', () => {
    const a = new ChunkAggregator()
    a.put(deltaWithMeta('hello', 'msg-001'))
    a.put(deltaWithMeta(' world', 'msg-001'))
    // Flush by non-chunk event
    a.put({ sessionUpdate: 'tool_call', toolCallId: 't1', title: 'Bash' })
    const ready = a.takeReady()
    // text batch should have messageId from delta
    const textBatches = ready.filter((b) => b.message.type === 'text')
    expect(textBatches.length).toBe(1)
    expect(textBatches[0].meta.messageId).toBe('msg-001')
    expect(textBatches[0].meta.chunkCount).toBe(2)
  })

  it('tool_call captured as non-delta with batch.raw', () => {
    const a = new ChunkAggregator()
    const evt = { sessionUpdate: 'tool_call', toolCallId: 't42', title: 'Write', rawInput: {} }
    a.put(evt)
    const ready = a.takeReady()
    expect(ready.some((b) => b.message.type === 'tool_use' && b.raw === evt)).toBe(true)
  })

  it('non-delta-only flushAndDrain returns aggregated:null', () => {
    const a = new ChunkAggregator()
    a.put({ sessionUpdate: 'tool_call', toolCallId: 't1', title: 'Bash' })
    const r = a.flushAndDrain()
    expect(r.aggregated).toBeNull()
    expect(r.extras.length).toBeGreaterThan(0)
  })

  it('per-batch chunkCount from _flushBuffer reset', () => {
    const a = new ChunkAggregator()
    a.put(deltaChunk('a')) // batch 1: 1 chunk
    a.put(deltaChunk('b'))
    a.put({ sessionUpdate: 'tool_call', toolCallId: 't1', title: 'Bash' }) // flush
    a.put(deltaChunk('x')) // batch 2: 1 chunk
    const r = a.flushAndDrain()
    expect(r.aggregated).not.toBeNull()
    // All text/thinking extras carry aggregated_text raw (no SDKMessage fallback)
    expect(r.extras.every((e) => e.raw !== undefined)).toBe(true)
  })

  it('first delta not duplicated in extras', () => {
    const a = new ChunkAggregator()
    a.put(deltaChunk('hello'))
    const r = a.flushAndDrain()
    expect(r.aggregated).not.toBeNull()
    // Only 1 item total: aggregated alone (no extras), since the single batch went to aggregated
    const aggMsg = r.aggregated!.normalized[0]
    const extrasContainAgg = r.extras.some((e) => e.msg === aggMsg)
    expect(extrasContainAgg).toBe(false)
  })

  it('raw chunks survive flushAndDrain for takeRawChunk', () => {
    const a = new ChunkAggregator()
    a.put(deltaChunk('hello'))
    a.flushAndDrain() // flush clears output but NOT raw chunks
    expect(a.takeRawChunk()).toBeDefined()
    expect(a.takeRawChunk()).toBeNull()
  })
})
