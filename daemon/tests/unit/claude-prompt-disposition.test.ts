/**
 * #190 新语义测试: Claude/Qwen prompt disposition
 *
 * 验证 prompt() 状态: 首次 started-turn, 活跃 turn 中连续调用返回 steered-turn,
 * closing/dead 返回 dropped。
 */

import type { Query, SDKUserMessage } from '@anthropic-ai/claude-agent-sdk'
import { describe, expect, it, vi } from 'vitest'
import { ClaudeRuntimeSession } from '../../src/runtime/claude/ClaudeRuntimeSession'
import { InputInbox } from '../../src/runtime/shared/input-inbox'

function makeSession(sessionId: string): ClaudeRuntimeSession {
  const query = Object.assign((async function* () {})(), {
    interrupt: vi.fn(),
    getContextUsage: vi.fn(),
  }) as unknown as Query
  return new ClaudeRuntimeSession({
    sessionId,
    runtimeSessionId: sessionId,
    query,
    inbox: new InputInbox<SDKUserMessage>(),
  })
}

describe('Claude prompt disposition', () => {
  it('first prompt returns started-turn', async () => {
    const s = makeSession('s1')

    const r = await s.prompt({ text: 'hello' })
    expect(r.disposition).toBe('started-turn')
  })

  it('second prompt before first output returns steered-turn', async () => {
    const s = makeSession('s2')

    await s.prompt({ text: 'first' })
    const r = await s.prompt({ text: 'second' })
    expect(r.disposition).toBe('steered-turn')
  })

  it('关闭后 prompt 返回 dropped', async () => {
    const s = makeSession('s3')

    await s.close()
    const r = await s.prompt({ text: 'late' })
    expect(r.disposition).toBe('dropped')
  })
})
