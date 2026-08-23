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

  it('non-text delta chunk preserved in raw-only via takeRawChunk', () => {
    const a = new ChunkAggregator()
    const imgChunk: GooseSessionUpdate = {
      sessionUpdate: 'agent_message_chunk',
      content: { type: 'image', source: { data: '...', mediaType: 'image/png' } },
    }
    a.put(imgChunk)
    // Non-text chunk not in _output (no takeReady)
    expect(a.takeReady()).toEqual([])
    // But available via takeRawChunk
    expect(a.takeRawChunk()).toBe(imgChunk)
    expect(a.takeRawChunk()).toBeNull()
  })

  it('non-text chunk flushes prior buffer then goes raw-only', () => {
    const a = new ChunkAggregator()
    a.put(deltaChunk('before '))
    const nonTextChunk: GooseSessionUpdate = {
      sessionUpdate: 'agent_message_chunk',
      content: { type: 'tool_use', id: 'tu1', name: 'bash', input: {} },
    }
    a.put(nonTextChunk)
    // Prior text is flushed as aggregated_text
    const r = a.flushAndDrain()
    expect(r.outputs).toHaveLength(1)
    expect(r.outputs[0].raw).toMatchObject({ type: 'aggregated_text', chunkCount: 1 })
    // Both text chunk and non-text chunk available as raw (in order)
    const raw1 = a.takeRawChunk()
    expect(raw1).toBeDefined()
    // First raw: the text delta chunk
    const raw2 = a.takeRawChunk()
    expect(raw2).toBeDefined()
    expect((raw2 as Record<string, unknown>).content).toMatchObject({ type: 'tool_use' })
    expect(a.takeRawChunk()).toBeNull()
  })

  it('non-text chunk interrupts aggregation: next text starts new buffer', () => {
    const a = new ChunkAggregator()
    a.put(deltaWithMeta('hello', 'msg-001'))
    // Non-text chunk interrupts
    a.put({
      sessionUpdate: 'agent_message_chunk',
      content: { type: 'image', source: {} },
    })
    // Next text chunk should start fresh (not appended to previous)
    a.put(deltaWithMeta('world', 'msg-002'))
    const r = a.flushAndDrain()
    // Expect 2 text outputs (not merged), each with chunkCount=1
    const textOutputs = r.outputs.filter(
      (o) =>
        typeof o.raw === 'object' &&
        o.raw !== null &&
        (o.raw as Record<string, unknown>).type === 'aggregated_text',
    )
    expect(textOutputs).toHaveLength(2)
    expect(textOutputs[0].raw).toMatchObject({ chunkCount: 1 })
    expect(textOutputs[1].raw).toMatchObject({ chunkCount: 1 })
    // Non-text chunk available as raw
    expect(a.takeRawChunk()).toBeDefined()
  })

  it('unknown sessionUpdate type preserved as raw-only', () => {
    const a = new ChunkAggregator()
    const usageUpdate: GooseSessionUpdate = {
      sessionUpdate: 'usage_update',
      used: 150,
      size: 200,
    }
    a.put(usageUpdate)
    // No conversion to _output for unknown type
    expect(a.takeReady()).toEqual([])
    // But preserved in _rawChunks
    expect(a.takeRawChunk()).toBe(usageUpdate)
    expect(a.takeRawChunk()).toBeNull()
  })

  it('preserves non-final tool_call_update as raw-only', () => {
    const a = new ChunkAggregator()
    const update: GooseSessionUpdate = {
      sessionUpdate: 'tool_call_update',
      toolCallId: 't-running',
      status: 'in_progress',
      content: [{ type: 'content', content: { type: 'text', text: 'partial fact' } }],
    }

    a.put(update)

    expect(a.takeReady()).toEqual([])
    expect(a.takeRawChunk()).toBe(update)
    expect(a.takeRawChunk()).toBeNull()
  })

  it('unknown sessionUpdate flushes prior buffer then goes raw-only', () => {
    const a = new ChunkAggregator()
    a.put(deltaChunk('hello '))
    a.put({ sessionUpdate: 'status_change', status: 'thinking' } as GooseSessionUpdate)
    // Prior text is flushed
    const r = a.flushAndDrain()
    expect(r.outputs).toHaveLength(1)
    expect(r.outputs[0].raw).toMatchObject({ type: 'aggregated_text', chunkCount: 1 })
    // Unknown update available as raw
    expect(a.takeRawChunk()).toBeDefined()
  })
})
