import { describe, expect, it } from 'vitest'
import { formatDuration, formatRelativeTime } from '@/pages/usage/usage-format'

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
