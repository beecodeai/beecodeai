import { describe, expect, it } from 'vitest'
import { GooseRuntimeSession } from '../../../src/runtime/goose/GooseRuntimeSession'

describe('Goose context usage', () => {
  it('reports percentage against the 225K effective window', async () => {
    const session = new GooseRuntimeSession({
      sessionId: 1,
      runtimeSessionId: 'r',
      extSessionId: 'e',
      conn: {} as never,
      proc: {} as never,
      onUpdate: () => undefined,
    })
    ;(session as unknown as { lastContextUsage: { used: number; size: number } }).lastContextUsage =
      {
        used: 144_000,
        size: 1_000_000,
      }
    const usage = await session.getContextUsage()
    expect(usage.status).toBe('available')
    if (usage.status !== 'available') return
    expect(usage.usage.maxTokens).toBe(225_000)
    expect(usage.usage.percentage).toBeCloseTo(64)
    expect(144_000).toBeLessThan(180_000)
  })
})
