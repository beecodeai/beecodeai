/**
 * LongLivedSession + TurnSink RuntimeOutput 生命周期测试 (v4.3)
 *
 * 替换被删除的 sdk-adapter/turn-executor 旧测试的核心覆盖。
 */

import type { SDKMessage } from '@anthropic-ai/claude-agent-sdk'
import { describe, expect, it, vi } from 'vitest'
import type { IRuntimeSession, PromptResult, RuntimeOutput } from '../../src/runtime/interface'
import { LongLivedSession } from '../../src/session/sdk-adapter'
import type { TurnSink } from '../../src/session/turn-executor'
import { makeSinkEvents } from '../../src/session/turn-executor'

function mockRuntime(messages: RuntimeOutput[]): IRuntimeSession {
  return {
    sessionId: 733997,
    async *messages() {
      for (const m of messages) yield m
    },
    prompt: vi.fn(async (): Promise<PromptResult> => ({ disposition: 'started-turn' })),
    interrupt: vi.fn(async () => {}),
    close: vi.fn(async () => {}),
  }
}

describe('LongLivedSession + TurnSink (v4.3)', () => {
  it('forwards RuntimeOutput through onOutput', async () => {
    const output: RuntimeOutput = {
      raw: { type: 'assistant' },
      normalized: [
        {
          type: 'assistant',
          message: { role: 'assistant', content: [{ type: 'text', text: 'hi' }] },
        } as SDKMessage,
      ],
    }
    const sink: TurnSink = {
      onRuntimeOutput: vi.fn(),
      onTerminal: vi.fn(),
    }
    const session = new LongLivedSession({
      sessionId: 335153,
      runtimeSession: mockRuntime([output]),
      events: makeSinkEvents(sink),
    })
    session.start()
    // Wait for consumer to process
    await new Promise((r) => setTimeout(r, 20))
    expect(sink.onRuntimeOutput).toHaveBeenCalledWith(output)
  })

  it('emits onDead from sink via onTerminal error', async () => {
    const errRuntime: IRuntimeSession = {
      sessionId: 472062,
      async *messages() {
        yield { raw: {}, normalized: [] } as RuntimeOutput
        throw new Error('SDK crash')
      },
      prompt: vi.fn(async (): Promise<PromptResult> => ({ disposition: 'started-turn' })),
      interrupt: vi.fn(async () => {}),
      close: vi.fn(async () => {}),
    }
    const sink: TurnSink = {
      onRuntimeOutput: vi.fn(),
      onTerminal: vi.fn(),
    }
    const session = new LongLivedSession({
      sessionId: 449419,
      runtimeSession: errRuntime,
      events: makeSinkEvents(sink),
    })
    session.start()
    await new Promise((r) => setTimeout(r, 20))
    expect(sink.onTerminal).toHaveBeenCalledWith(expect.objectContaining({ status: 'error' }))
  })

  it('emits onTurnEnd completed via sink onTerminal', async () => {
    const output: RuntimeOutput = {
      raw: { type: 'result', subtype: 'success' },
      normalized: [{ type: 'result', subtype: 'success', is_error: false } as SDKMessage],
    }
    const sink: TurnSink = {
      onRuntimeOutput: vi.fn(),
      onTerminal: vi.fn(),
    }
    const session = new LongLivedSession({
      sessionId: 296477,
      runtimeSession: mockRuntime([output]),
      events: makeSinkEvents(sink),
    })
    session.start()
    await new Promise((r) => setTimeout(r, 20))
    expect(sink.onTerminal).toHaveBeenCalledWith(expect.objectContaining({ status: 'completed' }))
  })
})
