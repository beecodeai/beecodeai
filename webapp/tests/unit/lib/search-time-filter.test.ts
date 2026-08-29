import { describe, expect, it } from 'vitest'
import { customTimeFilter, formatSearchDateRange, presetTimeFilter } from '@/lib/search-time-filter'

describe('search time filters', () => {
  it('freezes presets to inclusive local natural-day bounds', () => {
    const filter = presetTimeFilter('last7', new Date(2026, 7, 29, 10, 20))
    expect(filter).toEqual({
      kind: 'last7',
      label: '近 7 天',
      createdAtFrom: new Date(2026, 7, 23, 0, 0, 0, 0).getTime(),
      createdAtTo: new Date(2026, 7, 29, 23, 59, 59, 999).getTime(),
    })
  })

  it('orders custom dates and uses closed natural-day bounds', () => {
    const filter = customTimeFilter(new Date(2026, 7, 15), new Date(2026, 7, 1))
    expect(filter).toEqual({
      kind: 'custom',
      label: '2026/8/1–15',
      createdAtFrom: new Date(2026, 7, 1, 0, 0, 0, 0).getTime(),
      createdAtTo: new Date(2026, 7, 15, 23, 59, 59, 999).getTime(),
    })
  })

  it.each([
    [new Date(2026, 7, 1), new Date(2026, 7, 1), '2026/8/1'],
    [new Date(2026, 7, 1), new Date(2026, 7, 15), '2026/8/1–15'],
    [new Date(2026, 7, 29), new Date(2026, 8, 2), '2026/8/29–9/2'],
    [new Date(2025, 11, 31), new Date(2026, 0, 2), '2025/12/31–2026/1/2'],
  ])('formats compact title labels', (from, to, label) => {
    expect(formatSearchDateRange(from, to)).toBe(label)
  })
})
