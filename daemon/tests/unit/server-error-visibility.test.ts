/**
 * Server error visibility test (v4.3)
 *
 * 验证 RuntimeOutput 迁移后 turn-error/session-dead 错误可见性。
 * 替代被删除的 tests/server.test.ts 关键覆盖。
 */

import type { SDKMessage } from '@anthropic-ai/claude-agent-sdk'
import { describe, expect, it, vi } from 'vitest'
import type { IRuntimeSession, RuntimeOutput } from '../../src/runtime/interface'
import { LongLivedSession } from '../../src/session/sdk-adapter'
import type { TurnSink } from '../../src/session/turn-executor'
import { makeSinkEvents } from '../../src/session/turn-executor'

function mockRunOnce(output: RuntimeOutput): IRuntimeSession {
  return {
    sessionId: 355340,
    async *messages() {
      yield output
    },
    prompt: vi.fn(async () => ({ disposition: 'started-turn' }) as const),
    interrupt: vi.fn(async () => {}),
    close: vi.fn(async () => {}),
  }
}

function errorRuntime(): IRuntimeSession {
  return {
    sessionId: 472062,
    async *messages() {
      yield { raw: {}, normalized: [] }
      throw new Error('crash')
    },
    prompt: vi.fn(async () => ({ disposition: 'started-turn' }) as const),
    interrupt: vi.fn(async () => {}),
    close: vi.fn(async () => {}),
  }
}

describe('Server error visibility (v4.3)', () => {
  it('turn-error result triggers onTurnEnd with errorMessage', async () => {
    const errorMsg = 'Failed to deserialize JSON: unknown variant image_url'
    const result: RuntimeOutput = {
      raw: {
        type: 'result',
        subtype: 'error_during_execution',
        is_error: true,
        result: errorMsg,
        errors: [errorMsg],
      },
      normalized: [
        {
          type: 'result',
          subtype: 'error_during_execution',
          is_error: true,
          result: errorMsg,
          errors: [errorMsg],
        } as SDKMessage,
      ],
    }
    const sink: TurnSink = {
      onRuntimeOutput: vi.fn(),
      onTerminal: vi.fn(),
    }
    new LongLivedSession({
      sessionId: 394440,
      runtimeSession: mockRunOnce(result),
      events: makeSinkEvents(sink),
    }).start()
    await new Promise((r) => setTimeout(r, 20))
    expect(sink.onTerminal).toHaveBeenCalledWith(
      expect.objectContaining({
        status: 'turn-error',
        errorMessage: expect.stringContaining('image_url'),
      }),
    )
  })

  it('SDK crash triggers onTerminal error status', async () => {
    const sink: TurnSink = { onRuntimeOutput: vi.fn(), onTerminal: vi.fn() }
    const session = new LongLivedSession({
      sessionId: 603550,
      runtimeSession: errorRuntime(),
      events: makeSinkEvents(sink),
    })
    session.start()
    await new Promise((r) => setTimeout(r, 20))
    expect(sink.onTerminal).toHaveBeenCalledWith(expect.objectContaining({ status: 'error' }))
  })
})
