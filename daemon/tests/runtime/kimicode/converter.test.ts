import { describe, expect, it } from 'vitest'
import { KimiChunkAggregator } from '../../../src/runtime/kimicode/chunk-aggregator'

function normalized(aggregator: KimiChunkAggregator) {
  return aggregator.takeReady().flatMap((output) => output.normalized)
}

describe('Kimi ACP conversion', () => {
  it('waits for rawInput, keeps interleaved tool ids paired, and normalizes file inputs', () => {
    const aggregator = new KimiChunkAggregator()
    aggregator.put({
      sessionUpdate: 'tool_call',
      toolCallId: 'write-1',
      title: 'Write',
      status: 'pending',
    })
    aggregator.put({
      sessionUpdate: 'tool_call',
      toolCallId: 'bash-1',
      title: 'Bash',
      status: 'pending',
    })
    expect(normalized(aggregator)).toEqual([])

    aggregator.put({
      sessionUpdate: 'tool_call_update',
      toolCallId: 'bash-1',
      status: 'in_progress',
      rawInput: { command: 'pwd' },
    })
    aggregator.put({
      sessionUpdate: 'tool_call_update',
      toolCallId: 'write-1',
      status: 'in_progress',
      rawInput: { path: 'proof.txt', content: 'ok' },
    })
    aggregator.put({
      sessionUpdate: 'tool_call_update',
      toolCallId: 'write-1',
      status: 'completed',
      rawOutput: 'wrote file',
    })
    aggregator.put({
      sessionUpdate: 'tool_call_update',
      toolCallId: 'bash-1',
      status: 'failed',
      rawOutput: 'command failed',
    })

    expect(normalized(aggregator)).toEqual([
      expect.objectContaining({
        message: expect.objectContaining({
          content: [expect.objectContaining({ type: 'tool_use', id: 'bash-1', name: 'Bash' })],
        }),
      }),
      expect.objectContaining({
        message: expect.objectContaining({
          content: [
            expect.objectContaining({
              type: 'tool_use',
              id: 'write-1',
              name: 'Write',
              input: { file_path: 'proof.txt', content: 'ok' },
            }),
          ],
        }),
      }),
      expect.objectContaining({
        message: expect.objectContaining({
          content: [expect.objectContaining({ type: 'tool_result', tool_use_id: 'write-1' })],
        }),
      }),
      expect.objectContaining({
        message: expect.objectContaining({
          content: [
            expect.objectContaining({
              type: 'tool_result',
              tool_use_id: 'bash-1',
              is_error: true,
            }),
          ],
        }),
      }),
    ])
  })

  it('preserves raw update order when rawInput arrives in a later update', () => {
    const aggregator = new KimiChunkAggregator()
    const started = {
      sessionUpdate: 'tool_call',
      toolCallId: 'read-ordered',
      title: 'Read',
      status: 'pending',
    }
    const input = {
      sessionUpdate: 'tool_call_update',
      toolCallId: 'read-ordered',
      status: 'in_progress',
      rawInput: { path: 'ordered.txt' },
    }
    aggregator.put(started)
    aggregator.put(input)

    const outputs = aggregator.takeReady()
    expect(outputs.map((output) => output.raw)).toEqual([started, input])
    expect(outputs[0]?.normalized).toEqual([])
    expect(outputs[1]?.normalized).toHaveLength(1)
  })

  it('keeps the stable tool name when Kimi replaces title with progress text', () => {
    const aggregator = new KimiChunkAggregator()
    aggregator.put({
      sessionUpdate: 'tool_call',
      toolCallId: 'read-progress',
      title: 'Read',
      kind: 'read',
      status: 'pending',
    })
    aggregator.put({
      sessionUpdate: 'tool_call_update',
      toolCallId: 'read-progress',
      title: 'Reading /workspace/proof.txt',
      kind: 'read',
      status: 'in_progress',
      rawInput: { path: '/workspace/proof.txt' },
    })

    expect(normalized(aggregator)).toContainEqual(
      expect.objectContaining({
        message: expect.objectContaining({
          content: [
            expect.objectContaining({
              type: 'tool_use',
              name: 'Read',
              input: { file_path: '/workspace/proof.txt' },
            }),
          ],
        }),
      }),
    )
  })

  it('emits fallback tool_use before a terminal update that never supplied rawInput', () => {
    const aggregator = new KimiChunkAggregator()
    aggregator.put({
      sessionUpdate: 'tool_call',
      toolCallId: 'read-1',
      title: 'Read',
      status: 'pending',
    })
    aggregator.put({
      sessionUpdate: 'tool_call_update',
      toolCallId: 'read-1',
      status: 'failed',
      rawOutput: 'missing',
    })

    const outputs = aggregator.takeReady()
    const messages = outputs.flatMap((output) => output.normalized)
    expect(outputs).toHaveLength(2)
    expect(outputs[1]?.normalized).toHaveLength(2)
    expect(messages[0]).toMatchObject({
      message: { content: [{ type: 'tool_use', id: 'read-1', name: 'Read', input: {} }] },
    })
    expect(messages[1]).toMatchObject({
      message: {
        content: [
          { type: 'tool_result', tool_use_id: 'read-1', content: 'missing', is_error: true },
        ],
      },
    })
  })

  it('stores a terminal-only tool update once while projecting both tool messages', () => {
    const aggregator = new KimiChunkAggregator()
    const terminal = {
      sessionUpdate: 'tool_call',
      toolCallId: 'bash-terminal',
      title: 'Bash',
      status: 'completed',
      rawInput: { command: 'pwd' },
      rawOutput: '/workspace',
    }
    aggregator.put(terminal)

    const outputs = aggregator.takeReady()
    expect(outputs).toHaveLength(1)
    expect(outputs[0]?.raw).toBe(terminal)
    expect(outputs[0]?.normalized).toHaveLength(2)
  })

  it('maps ReadMediaFile images to the existing base64 image block', () => {
    const aggregator = new KimiChunkAggregator()
    aggregator.put({
      sessionUpdate: 'tool_call',
      toolCallId: 'image-1',
      title: 'ReadMediaFile',
    })
    aggregator.put({
      sessionUpdate: 'tool_call_update',
      toolCallId: 'image-1',
      status: 'in_progress',
      rawInput: { path: 'proof.png' },
    })
    aggregator.put({
      sessionUpdate: 'tool_call_update',
      toolCallId: 'image-1',
      status: 'completed',
      rawOutput: [
        { type: 'text', text: '<image>' },
        { type: 'image_url', imageUrl: { url: 'data:image/png;base64,aGVsbG8=' } },
      ],
    })

    expect(normalized(aggregator)).toEqual([
      expect.objectContaining({
        message: expect.objectContaining({
          content: [
            expect.objectContaining({
              type: 'tool_use',
              name: 'Read',
              input: { file_path: 'proof.png' },
            }),
          ],
        }),
      }),
      expect.objectContaining({
        message: expect.objectContaining({
          content: [
            expect.objectContaining({
              type: 'tool_result',
              content: [
                { type: 'text', text: '<image>' },
                {
                  type: 'image',
                  source: { type: 'base64', mediaType: 'image/png', data: 'aGVsbG8=' },
                },
              ],
            }),
          ],
        }),
      }),
    ])
  })

  it('closes an emitted tool card when interruption has no terminal tool update', () => {
    const aggregator = new KimiChunkAggregator()
    aggregator.put({
      sessionUpdate: 'tool_call_update',
      toolCallId: 'bash-1',
      title: 'Bash',
      status: 'in_progress',
      rawInput: { command: 'sleep 20' },
    })
    normalized(aggregator)

    expect(aggregator.finalizeInterrupted().flatMap((output) => output.normalized)).toEqual([
      expect.objectContaining({
        message: expect.objectContaining({
          content: [
            expect.objectContaining({
              type: 'tool_result',
              tool_use_id: 'bash-1',
              is_error: true,
            }),
          ],
        }),
      }),
    ])
  })
})
