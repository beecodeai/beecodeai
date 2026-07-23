import { describe, expect, it } from 'vitest'
import { formatDateTime } from '@/utils/time-format'

describe('formatDateTime', () => {
  it('uses a fixed local date-time format with zero-padded seconds', () => {
    const timestamp = new Date(2026, 0, 2, 3, 4, 5).getTime()

    expect(formatDateTime(timestamp)).toBe('2026-01-02 03:04:05')
  })
})
