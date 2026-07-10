/**
 * CodexRuntimeSession 事件处理测试
 *
 * 用最小 mock 验证 turn/completed 的 success/failure 分支。
 */

import { describe, expect, it, vi } from 'vitest'
import { CodexRuntimeSession } from '../../../src/runtime/codex/CodexRuntimeSession'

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

async function collectMessages(
  session: CodexRuntimeSession,
  _expectedCount: number,
): Promise<unknown[]> {
  const msgs: unknown[] = []
  for await (const msg of session.messages()) {
    msgs.push(msg)
    if (msg && (msg as Record<string, unknown>).type === 'result') {
      msgs.push(msg)
      break
    }
    if (msgs.length >= 20) break
  }
  return msgs
}

describe('CodexRuntimeSession', () => {
  it('turn/completed status=completed 应该 yield success result', async () => {
    const client = makeMockClient('completed')
    const session = new CodexRuntimeSession({
      sessionId: 'test-session',
      client: client as never,
      threadId: 'thread-1',
    })
    await session.prompt({ text: 'hello' })

    const msgsProm = collectMessages(session, 20).then((msgs) => {
      const result = msgs.find((m: Record<string, unknown>) => m.type === 'result') as
        | Record<string, unknown>
        | undefined
      return { result, msgs }
    })

    const { result } = await msgsProm
    expect(result).toBeDefined()
    expect((result as Record<string, unknown>)?.subtype).toBe('success')
    session.close()
  })

  it('turn/completed status=failed 应该 yield error result', async () => {
    const client = makeMockClient('failed', 'API error: bad model name')
    const session = new CodexRuntimeSession({
      sessionId: 'test-session',
      client: client as never,
      threadId: 'thread-1',
    })
    await session.prompt({ text: 'hello' })

    const msgsProm = collectMessages(session, 20).then((msgs) => {
      const result = msgs.find((m: Record<string, unknown>) => m.type === 'result') as
        | Record<string, unknown>
        | undefined
      return { result, msgs }
    })

    const { result } = await msgsProm
    expect(result).toBeDefined()
    expect((result as Record<string, unknown>)?.subtype).toBe('error_during_execution')
    expect((result as Record<string, unknown>)?.is_error).toBe(true)
    expect((result as Record<string, unknown>)?.result).toContain('bad model name')
    session.close()
  })
})
