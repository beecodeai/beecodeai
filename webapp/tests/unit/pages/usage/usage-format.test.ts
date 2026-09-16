import { describe, expect, it } from 'vitest'
import type { UsageDailyRow, UsageSourceReport } from '@/lib/sdk/modules/usage'
import { combineDailyUsage, formatDuration, formatRelativeTime } from '@/pages/usage/usage-format'

const emptyTokenUsage = {
  inputTokens: 0,
  outputTokens: 0,
  cacheReadTokens: 0,
  cacheCreationTokens: 0,
  totalTokens: 0,
  cacheHitRate: null,
}

describe('用量页时间格式', () => {
  it('formats report generation duration', () => {
    expect(formatDuration(999)).toBe('999ms')
    expect(formatDuration(1_250)).toBe('1.3 秒')
  })

  it('formats query time as a short relative description capped at one day', () => {
    const now = new Date('2026-09-05T04:00:00.000Z').getTime()

    expect(formatRelativeTime(now + 1_000, now)).toBe('刚刚')
    expect(formatRelativeTime(now - 500, now)).toBe('刚刚')
    expect(formatRelativeTime(now - 59_000, now)).toBe('59 秒前')
    expect(formatRelativeTime(now - 60_000, now)).toBe('1 分钟前')
    expect(formatRelativeTime(now - 59 * 60_000, now)).toBe('59 分钟前')
    expect(formatRelativeTime(now - 60 * 60_000, now)).toBe('1 小时前')
    expect(formatRelativeTime(now - 23 * 60 * 60_000, now)).toBe('23 小时前')
    expect(formatRelativeTime(now - 24 * 60 * 60_000, now)).toBe('一天前')
    expect(formatRelativeTime(now - 9 * 24 * 60 * 60_000, now)).toBe('一天前')
  })
})

describe('每日趋势的调用次数口径', () => {
  const source = (
    name: UsageSourceReport['source'],
    daily: UsageDailyRow[],
  ): UsageSourceReport => ({
    source: name,
    status: 'ok',
    totals: { ...emptyTokenUsage },
    models: [],
    daily,
  })

  it('only accumulates DeepSeek Harness call counts', () => {
    const rows = combineDailyUsage([
      source('deepseekharness', [
        { date: '2026-09-16', ...emptyTokenUsage, totalTokens: 10, callCount: 3 },
      ]),
      source('claude', [
        { date: '2026-09-16', ...emptyTokenUsage, totalTokens: 5, callCount: 100 },
      ]),
    ])
    expect(rows).toEqual([
      expect.objectContaining({ date: '2026-09-16', totalTokens: 15, callCount: 3 }),
    ])
  })

  it('omits the call count when DeepSeek Harness is not among the sources', () => {
    const rows = combineDailyUsage([
      source('claude', [
        { date: '2026-09-16', ...emptyTokenUsage, totalTokens: 5, callCount: 100 },
      ]),
    ])
    expect(rows[0]?.callCount).toBeUndefined()
  })
})
