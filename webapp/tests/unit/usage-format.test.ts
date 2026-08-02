import { describe, expect, it } from 'vitest'
import type { UsageSourceReport } from '@/lib/sdk/modules/usage'
import { combineDailyUsage, formatPercent, formatTokens } from '@/pages/usage-format'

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
      expect.objectContaining({ date: '2026-08-01', total_tokens: 10 }),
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
    input_tokens: total,
    output_tokens: 0,
    cache_read_tokens: 0,
    cache_creation_tokens: 0,
    total_tokens: total,
    cache_hit_rate: 0,
  }
}
