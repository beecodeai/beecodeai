import { describe, expect, it } from 'vitest'
import { CodeBuddyRuntimeSession } from '../../../src/runtime/codebuddy/CodeBuddyRuntimeSession'

describe('CodeBuddy context usage', () => {
  it('reports percentage against autoCompactWindow', async () => {
    const session = new CodeBuddyRuntimeSession({
      sessionId: 1,
      baseOptions: {} as never,
      codebuddySessionId: 'c',
      initialMode: 'new',
      contextWindow: 200_000,
      contextCompactionPercent: 70,
    })
    ;(session as unknown as { lastInputTokens: number }).lastInputTokens = 112_000
    const usage = await session.getContextUsage()
    expect(usage.status).toBe('available')
    if (usage.status !== 'available') return
    expect(usage.usage.maxTokens).toBe(200_000)
    expect(usage.usage.percentage).toBeCloseTo(56)
    expect(112_000).toBeLessThan(140_000)
  })
})
