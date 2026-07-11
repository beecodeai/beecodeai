/**
 * #190 新语义测试: Claude/Qwen prompt disposition
 *
 * 验证 prompt() 状态: 首次 started-turn, 活跃 turn 中连续调用返回 steered-turn,
 * closing/dead 返回 dropped。
 */

import { describe, expect, it } from 'vitest'
import { ClaudeRuntimeSession } from '../../src/runtime/claude/ClaudeRuntimeSession'

vi.mock('@anthropic-ai/claude-agent-sdk', () => ({
  query: vi.fn().mockImplementation(({ prompt }: any) => {
    // Return a mock query object with message iterator
    return {
      [Symbol.asyncIterator]: async function* () {
        // Messages drained from prompt iterable
        for await (const _msg of prompt) {
          // Yield a dummy assistant message to simulate "turn active"
          yield { type: 'assistant', message: { role: 'assistant', content: [] } }
        }
        // Signal turn end
        yield { type: 'result', subtype: 'success', tokens: { input: 10, output: 5 }, usage: {} }
      },
      interrupt: vi.fn(),
      close: vi.fn(),
      getContextUsage: vi.fn().mockResolvedValue(null),
    }
  }),
}))

import { vi } from 'vitest'

describe('Claude prompt disposition', () => {
  it('first prompt returns started-turn', async () => {
    const s = new ClaudeRuntimeSession({
      sessionId: 's1',
      options: { permissionMode: 'bypassPermissions' } as any,
    })

    const r = await s.prompt({ text: 'hello' })
    expect(r.disposition).toBe('started-turn')
  })

  it('second prompt before first output returns steered-turn', async () => {
    const s = new ClaudeRuntimeSession({
      sessionId: 's2',
      options: { permissionMode: 'bypassPermissions' } as any,
    })

    await s.prompt({ text: 'first' })
    const r = await s.prompt({ text: 'second' })
    expect(r.disposition).toBe('steered-turn')
  })

  it('关闭后 prompt 返回 dropped', async () => {
    const s = new ClaudeRuntimeSession({
      sessionId: 's3',
      options: { permissionMode: 'bypassPermissions' } as any,
    })

    await s.close()
    const r = await s.prompt({ text: 'late' })
    expect(r.disposition).toBe('dropped')
  })
})
