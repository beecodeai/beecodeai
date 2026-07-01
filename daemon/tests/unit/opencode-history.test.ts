/**
 * getOpenCodeHistory 单元测试
 *
 * 验证 OpenCode session.messages() → SDKMessage[] 的转换逻辑，
 * 特别是 assistant message 携带 error 且 parts 为空时的处理。
 */

import { describe, expect, it, vi } from 'vitest'

// mock @opencode-ai/sdk
vi.mock('@opencode-ai/sdk', () => ({
  createOpencodeClient: vi.fn(),
}))

// mock converter
vi.mock('../../src/runtime/opencode/converter', () => ({
  convertPart: vi.fn(),
}))

import type { OpencodeClient } from '@opencode-ai/sdk'
import { convertPart } from '../../src/runtime/opencode/converter'
import { getOpenCodeHistory } from '../../src/runtime/opencode/history'

function mockClient(
  messages: Array<{ info: Record<string, unknown>; parts: unknown[] }>,
): OpencodeClient {
  return {
    session: {
      messages: vi.fn().mockResolvedValue({ data: messages }),
    },
  } as unknown as OpencodeClient
}

describe('getOpenCodeHistory', () => {
  it('should return empty array when no messages', async () => {
    const client = mockClient([])
    const result = await getOpenCodeHistory(client, 'ses_test')
    expect(result).toEqual([])
  })

  it('should convert user text messages', async () => {
    const client = mockClient([
      {
        info: { role: 'user' },
        parts: [{ type: 'text', text: 'Hello from user' }],
      },
    ])

    const result = await getOpenCodeHistory(client, 'ses_test')
    expect(result).toHaveLength(1)
    expect(result[0].type).toBe('user')
    expect((result[0] as Record<string, unknown>).message).toEqual({
      role: 'user',
      content: [{ type: 'text', text: 'Hello from user' }],
    })
  })

  it('should skip non-text user parts', async () => {
    const client = mockClient([
      {
        info: { role: 'user' },
        parts: [{ type: 'tool_result', content: 'x' }],
      },
    ])

    const result = await getOpenCodeHistory(client, 'ses_test')
    expect(result).toHaveLength(0)
  })

  it('should convert assistant messages via convertPart', async () => {
    const mockTextPart = { type: 'text', text: 'Hello', time: { start: 1, end: 2 } }
    vi.mocked(convertPart).mockReturnValue([{ type: 'text', content: 'Hello' }])

    const client = mockClient([
      {
        info: { role: 'assistant' },
        parts: [mockTextPart],
      },
    ])

    const result = await getOpenCodeHistory(client, 'ses_test')
    expect(result).toHaveLength(1)
    expect(result[0].type).toBe('assistant')
    expect(convertPart).toHaveBeenCalledWith(mockTextPart)
  })

  it('should produce error result when assistant message has error and empty parts', async () => {
    const client = mockClient([
      {
        info: {
          role: 'assistant',
          error: {
            name: 'APIError',
            data: {
              message: 'Not Found',
              statusCode: 404,
              metadata: { url: 'https://example.com/api/messages' },
            },
          },
        },
        parts: [],
      },
    ])

    const result = await getOpenCodeHistory(client, 'ses_test')
    expect(result).toHaveLength(1)
    expect(result[0].type).toBe('result')
    const r = result[0] as Record<string, unknown>
    expect(r.subtype).toBe('error_during_execution')
    expect(r.is_error).toBe(true)
    expect(r.result).toContain('Not Found')
    expect(r.result).toContain('https://example.com/api/messages')
  })

  it('should produce error result when assistant message has error and parts is undefined', async () => {
    const client = mockClient([
      {
        info: {
          role: 'assistant',
          error: { name: 'TimeoutError', data: { message: 'Request timed out' } },
        },
        parts: undefined as unknown as unknown[],
      },
    ])

    const result = await getOpenCodeHistory(client, 'ses_test')
    expect(result).toHaveLength(1)
    expect(result[0].type).toBe('result')
    const r = result[0] as Record<string, unknown>
    expect(r.subtype).toBe('error_during_execution')
    expect(r.result).toContain('Request timed out')
  })

  it('should still convert parts when assistant message has error but also has parts', async () => {
    vi.mocked(convertPart).mockReturnValue([{ type: 'text', content: 'partial response' }])

    const client = mockClient([
      {
        info: { role: 'assistant', error: { name: 'WarningError', data: { message: 'warning' } } },
        parts: [{ type: 'text', text: 'partial response', time: { start: 1, end: 2 } }],
      },
    ])

    const result = await getOpenCodeHistory(client, 'ses_test')
    // Should get the part conversions, not the error override
    expect(result).toHaveLength(1)
    expect(result[0].type).toBe('assistant')
  })

  it('should handle error without data field', async () => {
    const client = mockClient([
      {
        info: { role: 'assistant', error: { name: 'UnknownError' } },
        parts: [],
      },
    ])

    const result = await getOpenCodeHistory(client, 'ses_test')
    expect(result).toHaveLength(1)
    expect(result[0].type).toBe('result')
    expect((result[0] as Record<string, unknown>).result).toContain('UnknownError')
  })

  it('should preserve message order for mixed messages', async () => {
    vi.mocked(convertPart).mockReturnValue([{ type: 'text', content: 'assistant reply' }])

    const client = mockClient([
      { info: { role: 'user' }, parts: [{ type: 'text', text: 'user msg 1' }] },
      {
        info: {
          role: 'assistant',
          error: { name: 'APIError', data: { message: 'fail' } },
        },
        parts: [],
      },
      { info: { role: 'user' }, parts: [{ type: 'text', text: 'user msg 2' }] },
      {
        info: { role: 'assistant' },
        parts: [{ type: 'text', text: 'ok', time: { start: 1, end: 2 } }],
      },
    ])

    const result = await getOpenCodeHistory(client, 'ses_test')

    expect(result).toHaveLength(4)
    expect(result[0].type).toBe('user')
    expect(result[1].type).toBe('result')
    expect(result[2].type).toBe('user')
    expect(result[3].type).toBe('assistant')
  })
})
