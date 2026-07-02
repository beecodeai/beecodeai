/**
 * CodexRuntimeSession 事件处理测试
 *
 * 用最小 mock 验证 turn/completed 的 success/failure 分支。
 */

import type { SDKUserMessage } from '@anthropic-ai/claude-agent-sdk'
import { describe, expect, it, vi } from 'vitest'
import { CodexRuntimeSession } from '../../../src/runtime/codex/CodexRuntimeSession'

// mock turn run — 不调用真实 app-server，通过 onEvent 注入假事件
function makeMockClient(status: 'completed' | 'failed', errorMsg?: string) {
  return {
    turn: {
      run: vi.fn().mockImplementation(
        (
          _params: unknown,
          opts: {
            onEvent?: (event: { method: string; params: Record<string, unknown> }) => void
          },
        ) => {
          const onEvent = opts.onEvent!
          // 模拟 turn stream 事件序列
          onEvent({
            method: 'turn/started',
            params: { turn: { id: 'turn-1' }, threadId: 'thread-1' },
          })
          onEvent({
            method: 'item/started',
            params: {
              item: { type: 'userMessage', id: 'msg-1', content: [] },
              threadId: 'thread-1',
              turnId: 'turn-1',
            },
          })
          onEvent({
            method: 'item/completed',
            params: {
              item: { type: 'userMessage', id: 'msg-1', content: [] },
              threadId: 'thread-1',
              turnId: 'turn-1',
            },
          })
          onEvent({
            method: 'turn/completed',
            params: {
              threadId: 'thread-1',
              turn: {
                id: 'turn-1',
                status,
                ...(errorMsg ? { error: { message: errorMsg } } : {}),
              },
            },
          })
          return Promise.resolve()
        },
      ),
    },
    close: vi.fn(),
  }
}

async function collectMessages(session: CodexRuntimeSession): Promise<unknown[]> {
  const msgs: unknown[] = []
  for await (const msg of session.messages()) {
    msgs.push(msg)
  }
  return msgs
}

describe('CodexRuntimeSession', () => {
  function makeInput(): AsyncIterable<SDKUserMessage> {
    let done = false
    return {
      [Symbol.asyncIterator]() {
        return {
          async next() {
            if (done) return { value: undefined as unknown as SDKUserMessage, done: true as const }
            done = true
            return {
              value: {
                type: 'user',
                message: { role: 'user', content: [{ type: 'text', text: 'hello' }] },
                parent_tool_use_id: null,
              } as SDKUserMessage,
              done: false as const,
            }
          },
        }
      },
    }
  }

  it('turn/completed status=completed 应该 yield success result', async () => {
    const client = makeMockClient('completed')
    const session = new CodexRuntimeSession({
      sessionId: 'test-session',
      client: client as never,
      threadId: 'thread-1',
      input: makeInput(),
    })

    const msgs = await collectMessages(session)
    const result = msgs.find((m: Record<string, unknown>) => m.type === 'result') as
      | Record<string, unknown>
      | undefined
    expect(result).toBeDefined()
    expect(result?.subtype).toBe('success')
  })

  it('turn/completed status=failed 应该 yield error result', async () => {
    const client = makeMockClient('failed', 'API error: bad model name')
    const session = new CodexRuntimeSession({
      sessionId: 'test-session',
      client: client as never,
      threadId: 'thread-1',
      input: makeInput(),
    })

    const msgs = await collectMessages(session)
    const result = msgs.find((m: Record<string, unknown>) => m.type === 'result') as
      | Record<string, unknown>
      | undefined
    expect(result).toBeDefined()
    expect(result?.subtype).toBe('error_during_execution')
    expect(result?.is_error).toBe(true)
    expect(result?.result).toContain('bad model name')
  })
})
