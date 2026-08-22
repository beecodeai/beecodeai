import { describe, expect, it } from 'vitest'
import type { UsageSourceReport } from '@/lib/sdk/modules/usage'
import { combineDailyUsage, formatPercent, formatTokens } from '@/pages/usage/usage-format'

describe('usage formatting', () => {
  it('combines healthy source daily rows and ignores failed sources', () => {
    const sources: UsageSourceReport[] = [
      {
        source: 'claude',
        status: 'ok',
        totals: tokenUsage(10),
        models: [],
        daily: [{ date: '2026-08-01', ...tokenUsage(10) }],
      },
      { source: 'codex', status: 'error', error: 'unreadable' },
    ]

    expect(combineDailyUsage(sources)).toEqual([
      expect.objectContaining({ date: '2026-08-01', totalTokens: 10 }),
    ])
  })

  it('uses compact token and percent labels', () => {
    expect(formatTokens(2_130_000_000)).toBe('2.13B')
    expect(formatTokens(4_690_000)).toBe('4.69M')
    expect(formatPercent(null)).toBe('—')
    expect(formatPercent(0.959)).toBe('95.9%')
  })
})

function tokenUsage(total: number) {
  return {
    inputTokens: total,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheCreationTokens: 0,
    totalTokens: total,
    cacheHitRate: 0,
  }
}
