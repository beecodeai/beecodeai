/**
 * Goose ChunkAggregator 单元测试 (v4.3)
 *
 * 验证 unified outputs array + delta raw-only + aggregated_text + order preservation。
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

  it('flushAndDrain empty returns outputs:[]', () => {
    expect(new ChunkAggregator().flushAndDrain().outputs).toEqual([])
  })

  it('flushAndDrain returns unified outputs with aggregated_text raw', () => {
    const a = new ChunkAggregator()
    a.put(deltaChunk('hello '))
    a.put(deltaChunk('world'))
    const r = a.flushAndDrain()
    expect(r.outputs).toHaveLength(1)
    expect(r.outputs[0].raw).toMatchObject({ type: 'aggregated_text', chunkCount: 2 })
  })

  it('takeReady items carry per-item meta with messageId', () => {
    const a = new ChunkAggregator()
    a.put(deltaWithMeta('hello', 'msg-001'))
    a.put(deltaWithMeta(' world', 'msg-001'))
    a.put({ sessionUpdate: 'tool_call', toolCallId: 't1', title: 'Bash' })
    const ready = a.takeReady()
    const textBatches = ready.filter((b) => b.message.type === 'text')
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

  it('preserves order: non-delta before delta in flush outputs', () => {
    const a = new ChunkAggregator()
    a.put({ sessionUpdate: 'tool_call', toolCallId: 't1', title: 'Bash' })
    a.put(deltaChunk('hello'))
    const r = a.flushAndDrain()
    expect(r.outputs).toHaveLength(2)
    // First output: tool_call (non-delta, raw is original event)
    expect(r.outputs[0].raw).toEqual({
      sessionUpdate: 'tool_call',
      toolCallId: 't1',
      title: 'Bash',
    })
    // Second output: delta → aggregated_text
    expect(r.outputs[1].raw).toMatchObject({ type: 'aggregated_text' })
  })

  it('raw chunks survive flushAndDrain for takeRawChunk', () => {
    const a = new ChunkAggregator()
    a.put(deltaChunk('hello'))
    a.flushAndDrain()
    expect(a.takeRawChunk()).toBeDefined()
    expect(a.takeRawChunk()).toBeNull()
  })
})
