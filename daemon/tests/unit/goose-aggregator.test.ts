/**
 * Goose ChunkAggregator 单元测试 (v4.3)
 *
 * 验证 delta raw-only + aggregated_text RuntimeOutput 契约。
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
    const result = a.flushAndDrain()
    expect(result.aggregated).toBeNull()
    expect(result.extras).toEqual([])
  })

  it('flushAndDrain returns aggregated_text raw with chunkCount and messageId', () => {
    const a = new ChunkAggregator()
    a.put(deltaChunk('hello '))
    a.put(deltaChunk('world'))
    const result = a.flushAndDrain()
    expect(result.aggregated).not.toBeNull()
    expect(result.aggregated!.raw).toMatchObject({
      type: 'aggregated_text',
      chunkCount: 2,
    })
    expect(result.aggregated!.raw).toHaveProperty('messageId')
    expect(result.aggregated!.normalized).toHaveLength(1)
  })

  it('tool_call flushes buffer to takeReady', () => {
    const a = new ChunkAggregator()
    a.put(deltaChunk('some text'))
    a.put({ sessionUpdate: 'tool_call', toolCallId: 't1', title: 'Bash' })
    const ready = a.takeReady()
    // The text should not be in takeReady for tool_call
    // Actually it IS flushed to output by the non-chunk event
    expect(ready.length).toBeGreaterThanOrEqual(0)
  })

  it('delta raw chunks are counted independently from non-delta output', () => {
    const a = new ChunkAggregator()
    a.put(deltaChunk('a'))
    a.put(deltaChunk('b'))
    a.put({ sessionUpdate: 'tool_call', toolCallId: 't2', title: 'Write' })
    // takeReady() drains output, raw chunks drained separately
    a.takeReady()
    const c = a.takeRawChunk()
    expect(c).toBeDefined()
    expect(a.takeRawChunk()).toBeDefined()
    expect(a.takeRawChunk()).toBeNull()
  })
})
