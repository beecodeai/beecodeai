/**
 * Claude prompt 契约测试
 *
 * prompt() 只回答 accepted/dropped；turn 开始与输入回执由 raw control fact 信号给出：
 *   - 首次 idle：TurnStarted + InputConsumed
 *   - 活跃 turn 中连续调用：仅 InputConsumed（不产生新 turn）
 *   - closing/dead：dropped
 */

import type { Query, SDKMessage, SDKUserMessage } from '@anthropic-ai/claude-agent-sdk'
import { describe, expect, it, vi } from 'vitest'
import { ClaudeRuntimeSession } from '../../src/runtime/claude/ClaudeRuntimeSession'
import { InputInbox } from '../../src/runtime/shared/input-inbox'

function makeSession(sessionId: string, queryMessages: SDKMessage[] = []): ClaudeRuntimeSession {
  const query = Object.assign(
    (async function* () {
      for (const message of queryMessages) yield message
    })(),
    { interrupt: vi.fn(), getContextUsage: vi.fn() },
  ) as unknown as Query
  return new ClaudeRuntimeSession({
    sessionId,
    runtimeSessionId: sessionId,
    query,
    inbox: new InputInbox<SDKUserMessage>(),
  })
}

function signalType(output: { raw: unknown; rawContentType: string }): string | undefined {
  if (output.rawContentType !== 'control_fact') return undefined
  return (output.raw as { type?: string } | null)?.type
}

describe('Claude prompt contract', () => {
  it('first prompt returns accepted and emits TurnStarted + InputConsumed', async () => {
    const s = makeSession('s1', [{ type: 'system', subtype: 'init' } as SDKMessage])
    const r = await s.prompt({ inputId: 'claude:1', text: 'hello' })
    expect(r.disposition).toBe('accepted')

    const signals: string[] = []
    for await (const output of s.messages()) {
      const type = signalType(output)
      if (type) signals.push(type)
      if (signals.length >= 2) break
    }
    expect(signals).toEqual(['TurnStarted', 'InputConsumed'])
  })

  it('second prompt before first output returns accepted without a new TurnStarted', async () => {
    const s = makeSession('s2', [{ type: 'system', subtype: 'init' } as SDKMessage])
    await s.prompt({ inputId: 'claude:2a', text: 'first' })
    const r = await s.prompt({ inputId: 'claude:2b', text: 'second' })
    expect(r.disposition).toBe('accepted')

    const signals: string[] = []
    for await (const output of s.messages()) {
      const type = signalType(output)
      if (type) signals.push(type)
      if (signals.length >= 3) break
    }
    expect(signals).toEqual(['TurnStarted', 'InputConsumed', 'InputConsumed'])
  })

  it('关闭后 prompt 返回 dropped', async () => {
    const s = makeSession('s3')
    await s.close()
    const r = await s.prompt({ inputId: 'claude:3', text: 'late' })
    expect(r.disposition).toBe('dropped')
  })
})
