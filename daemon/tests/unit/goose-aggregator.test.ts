import { describe, expect, it } from 'vitest'
import { ChunkAggregator } from '../../src/runtime/goose/chunk-aggregator'

describe('ChunkAggregator', () => {
  // ─── messageId-based coalesce ────────────────────────────────────────

  it('merges same messageId into one message', () => {
    const agg = new ChunkAggregator()
    agg.put({
      sessionUpdate: 'agent_message_chunk',
      content: { type: 'text', text: 'Hello' },
      _meta: { goose: { messageId: 'msg-1' } },
    })
    agg.put({
      sessionUpdate: 'agent_message_chunk',
      content: { type: 'text', text: ' world' },
      _meta: { goose: { messageId: 'msg-1' } },
    })
    const msgs = agg.flushAndDrain()
    expect(msgs).toHaveLength(1)
    expect(msgs[0]).toEqual({ type: 'text', content: 'Hello world' })
  })

  it('splits different messageId into separate messages', () => {
    const agg = new ChunkAggregator()
    agg.put({
      sessionUpdate: 'agent_message_chunk',
      content: { type: 'text', text: 'Hello' },
      _meta: { goose: { messageId: 'msg-1' } },
    })
    agg.put({
      sessionUpdate: 'agent_message_chunk',
      content: { type: 'text', text: 'World' },
      _meta: { goose: { messageId: 'msg-2' } },
    })
    const msgs = agg.flushAndDrain()
    expect(msgs).toHaveLength(2)
    expect(msgs[0]).toEqual({ type: 'text', content: 'Hello' })
    expect(msgs[1]).toEqual({ type: 'text', content: 'World' })
  })

  // ─── type-run fallback (no messageId) ────────────────────────────────

  it('merges consecutive same-type when no messageId', () => {
    const agg = new ChunkAggregator()
    agg.put({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Hello' } })
    agg.put({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: ' world' } })
    expect(agg.flushAndDrain()).toEqual([{ type: 'text', content: 'Hello world' }])
  })

  it('splits different kind (text→thinking) into separate', () => {
    const agg = new ChunkAggregator()
    agg.put({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Hello' } })
    agg.put({ sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'think' } })
    const msgs = agg.flushAndDrain()
    expect(msgs).toHaveLength(2)
    expect(msgs[0]).toEqual({ type: 'text', content: 'Hello' })
    expect(msgs[1]).toEqual({ type: 'thinking', content: 'think' })
  })

  // ─── tool_call boundary ──────────────────────────────────────────────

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
    const msgs = agg.flushAndDrain()
    expect(msgs.length).toBeGreaterThanOrEqual(2)
    expect(msgs[0]).toEqual({ type: 'text', content: 'Using tool' })
    expect(msgs[1]!.type).toBe('tool_use')
  })

  // ─── takeReady (non-destructive) vs flushAndDrain ──────────────────

  it('takeReady does NOT flush current buffer (20ms safety)', () => {
    const agg = new ChunkAggregator()
    // same messageId, first chunk
    agg.put({
      sessionUpdate: 'agent_message_chunk',
      content: { type: 'text', text: '你' },
      _meta: { goose: { messageId: 'msg-1' } },
    })

    // simulate 20ms poll: takeReady should be empty (buffer not flushed)
    expect(agg.takeReady()).toEqual([])

    // second chunk of same messageId
    agg.put({
      sessionUpdate: 'agent_message_chunk',
      content: { type: 'text', text: '好' },
      _meta: { goose: { messageId: 'msg-1' } },
    })

    // simulate 20ms poll again: still empty
    expect(agg.takeReady()).toEqual([])

    // final flushAndDrain → 1 message
    const msgs = agg.flushAndDrain()
    expect(msgs).toHaveLength(1)
    expect(msgs[0]).toEqual({ type: 'text', content: '你好' })
  })

  it('takeReady returns tool_call without flushing text buffer', () => {
    const agg = new ChunkAggregator()
    agg.put({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Hello' } })
    agg.put({
      sessionUpdate: 'tool_call',
      toolCallId: 'call-1',
      title: 'run',
      kind: 'execute',
      status: 'in_progress',
    })

    // takeReady should return both (text was auto-flushed by tool_call boundary)
    const ready = agg.takeReady()
    expect(ready.length).toBeGreaterThanOrEqual(2)
    expect(ready[0]).toEqual({ type: 'text', content: 'Hello' })
    expect(ready[1]!.type).toBe('tool_use')

    // current buffer should be empty
    expect(agg.flushAndDrain()).toEqual([])
  })

  // ─── flushAndDrain clears state ──────────────────────────────────────

  it('flushAndDrain returns empty after first call', () => {
    const agg = new ChunkAggregator()
    agg.put({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Hello' } })
    agg.flushAndDrain()
    expect(agg.flushAndDrain()).toEqual([])
  })

  // ─── edge cases ──────────────────────────────────────────────────────

  it('skips non-text content in chunks', () => {
    const agg = new ChunkAggregator()
    agg.put({ sessionUpdate: 'agent_message_chunk', content: { type: 'image', data: 'xxx' } })
    expect(agg.flushAndDrain()).toEqual([])
  })

  it('ignores usage_update and commands_update', () => {
    const agg = new ChunkAggregator()
    agg.put({ sessionUpdate: 'usage_update', used: 100, size: 200000 })
    agg.put({ sessionUpdate: 'available_commands_update', availableCommands: [] })
    expect(agg.flushAndDrain()).toEqual([])
  })
})
