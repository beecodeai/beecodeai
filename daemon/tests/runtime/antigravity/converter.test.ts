import { describe, expect, it } from 'vitest'
import { AntigravityChunkAggregator } from '../../../src/runtime/antigravity/chunk-aggregator'
import { convertSessionUpdate } from '../../../src/runtime/antigravity/converter'

describe('antigravity converter', () => {
  it('maps text, thinking and user chunks', () => {
    expect(
      convertSessionUpdate({
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: 'hi' },
      }),
    ).toEqual([{ type: 'text', content: 'hi' }])
    expect(
      convertSessionUpdate({
        sessionUpdate: 'agent_thought_chunk',
        content: { type: 'text', text: 'hmm' },
      }),
    ).toEqual([{ type: 'thinking', content: 'hmm' }])
    expect(
      convertSessionUpdate({
        sessionUpdate: 'user_message_chunk',
        content: { type: 'text', text: 'q' },
      }),
    ).toEqual([{ type: 'user_text', content: 'q' }])
  })

  it('canonicalizes run_command tool calls and maps completed output', () => {
    expect(
      convertSessionUpdate({
        sessionUpdate: 'tool_call',
        toolCallId: 'call-1',
        name: 'run_command',
        rawInput: { CommandLine: 'echo tool_ok', toolSummary: 'Echo', WaitMsBeforeAsync: 5000 },
      }),
    ).toEqual([
      {
        type: 'tool_use',
        id: 'call-1',
        name: 'Bash',
        input: {
          CommandLine: 'echo tool_ok',
          toolSummary: 'Echo',
          WaitMsBeforeAsync: 5000,
          command: 'echo tool_ok',
        },
      },
    ])
    expect(
      convertSessionUpdate({
        sessionUpdate: 'tool_call_update',
        toolCallId: 'call-1',
        status: 'completed',
        rawOutput: { output: 'tool_ok\r\n', exit_code: 0 },
        content: [
          {
            type: 'content',
            content: {
              type: 'text',
              text: 'Command exited with code 0.\n\nCommand output:\ntool_ok\r\n',
            },
          },
        ],
      }),
    ).toEqual([
      {
        type: 'tool_result',
        tool_use_id: 'call-1',
        content: 'Command exited with code 0.\n\nCommand output:\ntool_ok\r\n',
        is_error: false,
      },
    ])
  })

  it('canonicalizes file tools and marks failed tool results', () => {
    expect(
      convertSessionUpdate({
        sessionUpdate: 'tool_call',
        toolCallId: 'w1',
        name: 'write_to_file',
        rawInput: { TargetFile: '/tmp/a.txt', CodeContent: 'hello', Overwrite: true },
      }),
    ).toEqual([
      {
        type: 'tool_use',
        id: 'w1',
        name: 'Write',
        input: {
          TargetFile: '/tmp/a.txt',
          CodeContent: 'hello',
          Overwrite: true,
          file_path: '/tmp/a.txt',
          content: 'hello',
        },
      },
    ])
    expect(
      convertSessionUpdate({
        sessionUpdate: 'tool_call_update',
        toolCallId: 'w1',
        status: 'failed',
        content: [{ type: 'text', text: 'denied' }],
      }),
    ).toEqual([{ type: 'tool_result', tool_use_id: 'w1', content: 'denied', is_error: true }])
  })

  it('ignores in-progress tool updates and unknown update variants', () => {
    expect(
      convertSessionUpdate({
        sessionUpdate: 'tool_call_update',
        toolCallId: 'c',
        status: 'in_progress',
      }),
    ).toEqual([])
    expect(convertSessionUpdate({ sessionUpdate: 'session_info_update', title: 'x' })).toEqual([])
  })
})

describe('antigravity chunk aggregator', () => {
  it('keeps raw deltas and flushes one aggregated assistant message', () => {
    const aggregator = new AntigravityChunkAggregator()
    expect(
      aggregator.put({
        sessionUpdate: 'agent_message_chunk',
        messageId: 'm1',
        content: { type: 'text', text: 'Hel' },
      }),
    ).toEqual([
      {
        raw: {
          sessionUpdate: 'agent_message_chunk',
          messageId: 'm1',
          content: { type: 'text', text: 'Hel' },
        },
        rawContentType: 'delta_chunk',
      },
    ])
    aggregator.put({
      sessionUpdate: 'agent_message_chunk',
      messageId: 'm1',
      content: { type: 'text', text: 'lo' },
    })
    const flushed = aggregator.flush('flush')
    expect(flushed).toHaveLength(1)
    expect(flushed[0]!.rawContentType).toBe('aggregated_text')
    expect(flushed[0]!.raw).toMatchObject({
      kind: 'text',
      messageId: 'm1',
      chunkCount: 2,
      reason: 'flush',
    })
    expect((flushed[0]!.msg as any).message.content).toEqual([{ type: 'text', text: 'Hello' }])
  })

  it('flushes text before a tool call and preserves unknown updates as raw durable events', () => {
    const aggregator = new AntigravityChunkAggregator()
    aggregator.put({
      sessionUpdate: 'agent_message_chunk',
      messageId: 'm1',
      content: { type: 'text', text: 'step' },
    })
    const toolItems = aggregator.put({
      sessionUpdate: 'tool_call',
      toolCallId: 'c1',
      name: 'run_command',
      rawInput: { CommandLine: 'ls' },
    })
    expect(toolItems.map((item) => item.rawContentType)).toEqual([
      'aggregated_text',
      'durable_event',
    ])
    expect((toolItems[1]!.msg as any).message.content[0]).toMatchObject({
      type: 'tool_use',
      name: 'Bash',
    })
    const unknown = aggregator.put({ sessionUpdate: 'usage_update', used: 1, size: 10 })
    expect(unknown).toEqual([
      {
        raw: { sessionUpdate: 'usage_update', used: 1, size: 10 },
        rawContentType: 'durable_event',
      },
    ])
  })
})
