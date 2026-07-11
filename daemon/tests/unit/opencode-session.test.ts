/**
 * OpenCodeRuntimeSession 单元测试 — system 提示词注入
 *
 * 验证每轮 promptAsync 都携带 system 字段
 * （OpenCode 的 system 是 per-user-message，不复用历史）
 */

import { describe, expect, it, vi } from 'vitest'
import { OpenCodeRuntimeSession } from '../../src/runtime/opencode/OpenCodeRuntimeSession.bridge'
import type { AgentContext } from '../../src/services/system-prompt'
import { buildSystemPrompt } from '../../src/services/system-prompt'

/** 最小化 mock：使 messages() 走完一轮即结束 */
function mockClient(opts?: {
  streamEvents?: Array<{ type: string; properties?: Record<string, unknown> }>
}): {
  client: Record<string, unknown>
  promptAsyncSpy: ReturnType<typeof vi.fn>
} {
  const promptAsyncSpy = vi.fn().mockResolvedValue(undefined)
  const defaultStream = (async function* () {
    yield { type: 'session.idle', properties: { sessionID: 'ses_test' } }
  })()

  const stream = opts?.streamEvents
    ? (async function* () {
        for (const event of opts.streamEvents) {
          yield event
        }
      })()
    : defaultStream

  const client = {
    session: {
      promptAsync: promptAsyncSpy,
      abort: vi.fn().mockResolvedValue(undefined),
    },
    event: {
      subscribe: vi.fn().mockResolvedValue({ stream }),
    },
  }

  return { client, promptAsyncSpy }
}

const dummyContext: AgentContext = {
  agent: { id: 'test-agent', display_name: 'Test Agent', description: 'for testing' },
  repo: {
    id: 'test-repo',
    repo_type: 'local_path',
    git_url: null,
    branch: 'main',
    description: null,
    subdirectory: null,
    local_path: '/tmp/test',
  },
}

describe('OpenCodeRuntimeSession — system prompt injection', () => {
  it('首轮 promptAsync 携带 system 字段', async () => {
    const { client, promptAsyncSpy } = mockClient()

    const session = new OpenCodeRuntimeSession({
      sessionId: 's1',
      opencodeSessionId: 'ses_test',
      client: client as never,
      input: (async function* () {
        yield { type: 'user', message: { role: 'user', content: 'hello' } } as never
      })(),
      agentContext: dummyContext,
    })

    for await (const _ of session.messages()) {
      // drain
    }

    expect(promptAsyncSpy).toHaveBeenCalledTimes(1)
    const callBody = promptAsyncSpy.mock.calls[0][0].body
    expect(callBody.system).toBeDefined()
    expect(callBody.system).toBe(buildSystemPrompt(dummyContext))
    expect(callBody.system).toContain('beecodeai comment create')
  })

  it('第二轮 promptAsync 仍然携带 system 字段（不复用历史）', async () => {
    const { client, promptAsyncSpy } = mockClient()

    const session = new OpenCodeRuntimeSession({
      sessionId: 's2',
      opencodeSessionId: 'ses_test',
      client: client as never,
      input: (async function* () {
        yield { type: 'user', message: { role: 'user', content: 'turn 1' } } as never
        yield { type: 'user', message: { role: 'user', content: 'turn 2' } } as never
      })(),
      agentContext: dummyContext,
    })

    for await (const _ of session.messages()) {
      // drain all turns
    }

    expect(promptAsyncSpy).toHaveBeenCalledTimes(2)

    // Turn 1
    const body1 = promptAsyncSpy.mock.calls[0][0].body
    expect(body1.system).toBeDefined()
    expect(body1.system).toContain('beecodeai comment create')

    // Turn 2 — 仍然有 system
    const body2 = promptAsyncSpy.mock.calls[1][0].body
    expect(body2.system).toBeDefined()
    expect(body2.system).toContain('beecodeai comment create')
  })

  it('无 agentContext 时不注入 system 字段（向后兼容）', async () => {
    const { client, promptAsyncSpy } = mockClient()

    const session = new OpenCodeRuntimeSession({
      sessionId: 's3',
      opencodeSessionId: 'ses_test',
      client: client as never,
      input: (async function* () {
        yield { type: 'user', message: { role: 'user', content: 'hello' } } as never
      })(),
      // agentContext 未提供
    })

    for await (const _ of session.messages()) {
      // drain
    }

    expect(promptAsyncSpy).toHaveBeenCalledTimes(1)
    const callBody = promptAsyncSpy.mock.calls[0][0].body
    expect(callBody.system).toBeUndefined()
  })
})

// ─── SSE 错误事件处理 ──────────────────────────────────────────────

describe('OpenCodeRuntimeSession — SSE error handling', () => {
  it('message.updated with error, no parts → session.idle 产 error result', async () => {
    const { client } = mockClient({
      streamEvents: [
        {
          type: 'message.updated',
          properties: {
            sessionID: 'ses_test',
            // 真实 SSE: properties.info = MessageInfo，不含 parts
            info: {
              role: 'assistant',
              error: {
                name: 'APIError',
                data: {
                  message: 'Not Found',
                  metadata: { url: 'https://example.com/messages' },
                },
              },
            },
          },
        },
        { type: 'session.idle', properties: { sessionID: 'ses_test' } },
      ],
    })

    const session = new OpenCodeRuntimeSession({
      sessionId: 's_err',
      opencodeSessionId: 'ses_test',
      client: client as never,
      input: (async function* () {
        yield { type: 'user', message: { role: 'user', content: 'hi' } } as never
      })(),
    })

    const messages: unknown[] = []
    for await (const msg of session.messages()) {
      messages.push(msg)
    }

    // 应该产出 error result，不是 success
    const resultMsgs = messages.filter((m) => (m as Record<string, unknown>).type === 'result')
    expect(resultMsgs).toHaveLength(1)
    const result = resultMsgs[0] as Record<string, unknown>
    expect(result.subtype).toBe('error_during_execution')
    expect(result.is_error).toBe(true)
    expect(result.result).toContain('Not Found')
    expect(result.result).toContain('https://example.com/messages')
  })

  it('session.idle without prior error → 正常 success result', async () => {
    const { client } = mockClient({
      streamEvents: [{ type: 'session.idle', properties: { sessionID: 'ses_test' } }],
    })

    const session = new OpenCodeRuntimeSession({
      sessionId: 's_ok',
      opencodeSessionId: 'ses_test',
      client: client as never,
      input: (async function* () {
        yield { type: 'user', message: { role: 'user', content: 'hi' } } as never
      })(),
    })

    const messages: unknown[] = []
    for await (const msg of session.messages()) {
      messages.push(msg)
    }

    const resultMsgs = messages.filter((m) => (m as Record<string, unknown>).type === 'result')
    expect(resultMsgs).toHaveLength(1)
    const result = resultMsgs[0] as Record<string, unknown>
    expect(result.subtype).toBe('success')
  })

  it('message.updated with error but parts received → success（不触发 error）', async () => {
    const { client } = mockClient({
      streamEvents: [
        // 先收到 part → hasReceivedParts = true
        {
          type: 'message.part.updated',
          properties: {
            sessionID: 'ses_test',
            part: { type: 'text', text: 'partial', time: { start: 1, end: 2 } },
          },
        },
        // 后收到 message.updated with error → 但因 hasReceivedParts，不覆盖
        {
          type: 'message.updated',
          properties: {
            sessionID: 'ses_test',
            info: {
              role: 'assistant',
              error: { name: 'WarningError', data: { message: 'warning' } },
            },
          },
        },
        { type: 'session.idle', properties: { sessionID: 'ses_test' } },
      ],
    })

    const session = new OpenCodeRuntimeSession({
      sessionId: 's_warn',
      opencodeSessionId: 'ses_test',
      client: client as never,
      input: (async function* () {
        yield { type: 'user', message: { role: 'user', content: 'hi' } } as never
      })(),
    })

    const messages: unknown[] = []
    for await (const msg of session.messages()) {
      messages.push(msg)
    }

    // 已收到 parts，不触发 error result
    const resultMsgs = messages.filter((m) => (m as Record<string, unknown>).type === 'result')
    expect(resultMsgs).toHaveLength(1)
    const result = resultMsgs[0] as Record<string, unknown>
    expect(result.subtype).toBe('success')
  })
})
