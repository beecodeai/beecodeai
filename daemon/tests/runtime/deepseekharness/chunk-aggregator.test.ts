import { describe, expect, it } from 'vitest'
import { DeepSeekHarnessChunkAggregator } from '../../../src/runtime/deepseekharness/chunk-aggregator'

describe('DeepSeekHarnessChunkAggregator', () => {
  it('preserves raw updates and projects text, thought, and paired tools', () => {
    const aggregator = new DeepSeekHarnessChunkAggregator()
    aggregator.put({
      sessionUpdate: 'agent_message_chunk',
      content: { type: 'text', text: 'hello ' },
    })
    aggregator.put({
      sessionUpdate: 'agent_message_chunk',
      content: { type: 'text', text: 'world' },
    })
    aggregator.put({
      sessionUpdate: 'agent_thought_chunk',
      content: { type: 'text', text: 'thinking' },
    })
    aggregator.put({
      sessionUpdate: 'tool_call',
      toolCallId: 'tool-1',
      title: 'Read',
      rawInput: { path: 'README.md' },
    })
    aggregator.put({
      sessionUpdate: 'tool_call_update',
      toolCallId: 'tool-1',
      status: 'completed',
      rawOutput: [{ type: 'text', text: 'contents' }],
    })
    aggregator.put({ sessionUpdate: 'future_update', value: 1 })

    const outputs = aggregator.flushAndDrain()
    const messages = outputs.flatMap((output) => output.normalized)
    expect(JSON.stringify(messages)).toContain('hello world')
    expect(JSON.stringify(messages)).toContain('thinking')
    expect(JSON.stringify(messages)).toContain('tool-1')
    expect(JSON.stringify(messages)).toContain('contents')
    expect(
      outputs.some(
        (output) =>
          (output.raw as { sessionUpdate?: string }).sessionUpdate === 'future_update' &&
          output.normalized.length === 0,
      ),
    ).toBe(true)
    expect(aggregator.hasAssistantText()).toBe(true)
  })

  it('closes an unfinished tool when interrupted', () => {
    const aggregator = new DeepSeekHarnessChunkAggregator()
    aggregator.put({
      sessionUpdate: 'tool_call',
      toolCallId: 'tool-1',
      title: 'Bash',
      rawInput: { command: 'sleep 30' },
    })

    expect(JSON.stringify(aggregator.finalizeInterrupted())).toContain('Tool execution interrupted')
  })
})
