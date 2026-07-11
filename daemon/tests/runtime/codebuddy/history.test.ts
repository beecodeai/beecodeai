/**
 * getCodeBuddyHistory — V1 query({ options: { resume } }) 单元测试
 *
 * 验证：省略 prompt + resume 选项 → CLI 回放历史；迭代结束 return() 释放。
 * SDK 的 query / Query 全部 mock，不启动真实 CLI。
 */

import { beforeEach, describe, expect, it, vi } from 'vitest'

const mockQuery = vi.fn()
vi.mock('@tencent-ai/agent-sdk', () => ({
  query: (...args: unknown[]) => mockQuery(...args),
}))

import { getCodeBuddyHistory } from '../../../src/runtime/codebuddy/history'

interface FakeQuery {
  options: { resume?: string }
  [Symbol.asyncIterator]: () => AsyncGenerator<Record<string, unknown>>
  return: ReturnType<typeof vi.fn>
}

let fakeMessages: Array<Record<string, unknown>> = []

function makeFakeQuery(params: { options?: Record<string, unknown> }): FakeQuery {
  const q: FakeQuery = {
    options: (params.options ?? {}) as { resume?: string },
    return: vi.fn().mockResolvedValue(undefined),
  }
  q[Symbol.asyncIterator] = async function* () {
    for (const m of fakeMessages) yield m
  }
  return q
}

beforeEach(() => {
  mockQuery.mockClear()
  mockQuery.mockImplementation((params: { options?: Record<string, unknown> }) =>
    makeFakeQuery(params),
  )
  fakeMessages = [
    { type: 'user', message: { role: 'user', content: 'hi' } },
    {
      type: 'assistant',
      message: { role: 'assistant', content: [{ type: 'text', text: 'hello' }] },
    },
    { type: 'result', subtype: 'success', result: 'ok', is_error: false },
  ]
})

describe('getCodeBuddyHistory (V1 query resume)', () => {
  it('用 resume 选项创建 query 且省略 prompt', async () => {
    const msgs = await getCodeBuddyHistory({ sessionId: 'rid-1', workdir: '/tmp', providerEnv: {} })

    expect(mockQuery).toHaveBeenCalledTimes(1)
    const call = mockQuery.mock.calls[0][0]
    expect(call.prompt).toBeUndefined()
    expect(call.options.resume).toBe('rid-1')
    // 历史消息被转换并返回（result 也计入回放）
    expect(Array.isArray(msgs)).toBe(true)
    expect(msgs.length).toBe(3)
    expect(msgs[0].type).toBe('user')
    expect(msgs[1].type).toBe('assistant')
    expect(msgs[2].type).toBe('result')
  })

  it('迭代结束后调用 return() 释放查询', async () => {
    await getCodeBuddyHistory({ sessionId: 'rid-2', workdir: '/tmp', providerEnv: {} })
    const fake = mockQuery.mock.results[0].value as FakeQuery
    expect(fake.return).toHaveBeenCalledOnce()
  })

  it('convertCodeBuddyMessage 返回 null 的消息被过滤', async () => {
    fakeMessages = [
      { type: 'stream_event', ...{} },
      { type: 'user', message: { role: 'user', content: 'kept' } },
    ]
    const msgs = await getCodeBuddyHistory({ sessionId: 'rid-3', workdir: '/tmp', providerEnv: {} })
    expect(msgs.length).toBe(1)
    expect(msgs[0].type).toBe('user')
  })
})
