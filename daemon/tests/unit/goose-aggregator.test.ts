import { describe, expect, it } from 'vitest'
import { ChunkAggregator } from '../../src/runtime/goose/chunk-aggregator'

describe('ChunkAggregator', () => {
  it('merges same messageId text chunks into one message', () => {
    const agg = new ChunkAggregator()
    agg.put({
      sessionUpdate: 'agent_message_chunk',
      content: {
        type: 'text',
        text: 'Hello',
        _meta: { goose: { messageId: 'msg-1' } },
      },
    })
    agg.put({
      sessionUpdate: 'agent_message_chunk',
      content: {
        type: 'text',
        text: ' world',
        _meta: { goose: { messageId: 'msg-1' } },
      },
    })
    const msgs = agg.drain()
    expect(msgs).toHaveLength(1)
    expect(msgs[0]).toEqual({ type: 'text', content: 'Hello world' })
  })

  it('splits different messageId into separate messages', () => {
    const agg = new ChunkAggregator()
    agg.put({
      sessionUpdate: 'agent_message_chunk',
      content: {
        type: 'text',
        text: 'Hello',
        _meta: { goose: { messageId: 'msg-1' } },
      },
    })
    agg.put({
      sessionUpdate: 'agent_message_chunk',
      content: {
        type: 'text',
        text: 'World',
        _meta: { goose: { messageId: 'msg-2' } },
      },
    })
    const msgs = agg.drain()
    expect(msgs).toHaveLength(2)
    expect(msgs[0]).toEqual({ type: 'text', content: 'Hello' })
    expect(msgs[1]).toEqual({ type: 'text', content: 'World' })
  })

  it('merges consecutive same-type chunks when no messageId', () => {
    const agg = new ChunkAggregator()
    agg.put({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Hello' } })
    agg.put({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: ' world' } })
    const msgs = agg.drain()
    expect(msgs).toHaveLength(1)
    expect(msgs[0]).toEqual({ type: 'text', content: 'Hello world' })
  })

  it('splits different kind (text → thinking) into separate messages', () => {
    const agg = new ChunkAggregator()
    agg.put({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Hello' } })
    agg.put({
      sessionUpdate: 'agent_thought_chunk',
      content: { type: 'text', text: 'thinking...' },
    })
    const msgs = agg.drain()
    expect(msgs).toHaveLength(2)
    expect(msgs[0]).toEqual({ type: 'text', content: 'Hello' })
    expect(msgs[1]).toEqual({ type: 'thinking', content: 'thinking...' })
  })

  it('flush empties buffer without clearing', () => {
    const agg = new ChunkAggregator()
    agg.put({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Hello' } })
    agg.flush()
    // flush should not clear — drain does
    agg.put({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: ' world' } })
    const msgs = agg.drain()
    expect(msgs).toHaveLength(1)
    expect(msgs[0]).toEqual({ type: 'text', content: ' world' })
  })

  it('tool_call flushes text buffer first', () => {
    const agg = new ChunkAggregator()
    agg.put({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Using tool' } })
    agg.put({
      sessionUpdate: 'tool_call',
      toolCallId: 'call-1',
      title: 'read file',
      kind: 'read',
      status: 'in_progress',
    })
    const msgs = agg.drain()
    expect(msgs.length).toBeGreaterThanOrEqual(2)
    expect(msgs[0]).toEqual({ type: 'text', content: 'Using tool' })
    expect(msgs[1]!.type).toBe('tool_use')
  })

  it('drain returns empty after first drain', () => {
    const agg = new ChunkAggregator()
    agg.put({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Hello' } })
    agg.drain()
    expect(agg.drain()).toEqual([])
  })

  it('skips non-text content in chunks', () => {
    const agg = new ChunkAggregator()
    agg.put({
      sessionUpdate: 'agent_message_chunk',
      content: { type: 'image', data: 'xxx' },
    })
    expect(agg.drain()).toEqual([])
  })

  it('ignores usage_update and available_commands_update', () => {
    const agg = new ChunkAggregator()
    agg.put({ sessionUpdate: 'usage_update', used: 100, size: 200000 })
    agg.put({ sessionUpdate: 'available_commands_update', availableCommands: [] })
    expect(agg.drain()).toEqual([])
  })
})
