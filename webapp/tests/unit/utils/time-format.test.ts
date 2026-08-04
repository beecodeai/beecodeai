import { afterEach, describe, expect, it, vi } from 'vitest'
import { formatDateTime, formatTime } from '@/utils/time-format'

afterEach(() => {
  vi.useRealTimers()
})

describe('formatTime', () => {
  it('shows the event hour and minute when the timestamp is in the future', () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date(2026, 7, 4, 14, 36))

    expect(formatTime(new Date(2026, 7, 4, 14, 37).getTime())).toBe('14:37')
  })

  it('shows the event hour and minute when the timestamp is on a future date', () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date(2026, 7, 4, 14, 36))

    expect(formatTime(new Date(2026, 7, 5, 9, 8).getTime())).toBe('09:08')
  })

  it('keeps the existing display rules for present and past timestamps', () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date(2026, 7, 4, 14, 36))

    expect(formatTime(new Date(2026, 7, 4, 9, 8).getTime())).toBe('09:08')
    expect(formatTime(new Date(2026, 7, 3, 14, 35).getTime())).toBe('1天前')
    expect(formatTime(new Date(2026, 6, 28, 14, 36).getTime())).toBe('7月28日')
  })
})

describe('formatDateTime', () => {
  it('uses a fixed local date-time format with zero-padded seconds', () => {
    const timestamp = new Date(2026, 0, 2, 3, 4, 5).getTime()

    expect(formatDateTime(timestamp)).toBe('2026-01-02 03:04:05')
  })
})
