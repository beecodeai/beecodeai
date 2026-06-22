/**
 * rrule-utils.test.ts — RRULE 工具库单元测试
 *
 * 覆盖：buildRrule、describeRrule、localToDtstart、dtstartToLocalTime
 */

import { describe, expect, it } from 'vitest'
import type { LocalTime } from '@/lib/rrule-utils'
import {
  buildRrule,
  classifyRrule,
  describeRrule,
  dtstartToLocalTime,
  localToDtstart,
} from '@/lib/rrule-utils'

// ─── buildRrule ──────────────────────────────────────────────────────

describe('buildRrule', () => {
  it('手动触发 → { null, null }', () => {
    const result = buildRrule({ kind: 'manual' })
    expect(result).toEqual({ recurrenceRule: null, dtstart: null })
  })

  it('每天 09:00 → FREQ=DAILY', () => {
    // 用一个固定时间，确保 09:00 已过，dtstart 取明天
    const now = new Date('2026-06-20T10:00:00')
    const result = buildRrule({ kind: 'daily', time: { hour: 9, minute: 0 } }, now)

    expect(result.recurrenceRule).toBe('FREQ=DAILY')
    expect(result.dtstart).not.toBeNull()

    // dtstart 应该是明天 09:00 的 UTC epoch ms
    const dtstart = new Date(result.dtstart!)
    expect(dtstart.getHours()).toBe(9)
    expect(dtstart.getMinutes()).toBe(0)
    // 应该是明天
    expect(dtstart.getDate()).toBe(21)
  })

  it('工作日 09:00 → FREQ=WEEKLY;BYDAY=MO,TU,WE,TH,FR', () => {
    const now = new Date('2026-06-20T08:00:00') // 09:00 还没到
    const result = buildRrule({ kind: 'weekdays', time: { hour: 9, minute: 0 } }, now)

    expect(result.recurrenceRule).toContain('FREQ=WEEKLY')
    expect(result.recurrenceRule).toContain('BYDAY=MO,TU,WE,TH,FR')
    expect(result.dtstart).not.toBeNull()

    // dtstart 应该是今天 09:00（还没过）
    const dtstart = new Date(result.dtstart!)
    expect(dtstart.getHours()).toBe(9)
    expect(dtstart.getDate()).toBe(20)
  })

  it('每周一、三、五 14:00 → FREQ=WEEKLY;BYDAY=MO,WE,FR', () => {
    const now = new Date('2026-06-20T15:00:00') // 14:00 已过
    const result = buildRrule(
      { kind: 'weekly', weekdays: ['MO', 'WE', 'FR'], time: { hour: 14, minute: 0 } },
      now,
    )

    expect(result.recurrenceRule).toContain('FREQ=WEEKLY')
    expect(result.recurrenceRule).toContain('BYDAY=MO,WE,FR')
    expect(result.dtstart).not.toBeNull()

    // dtstart 应该是明天 14:00（今天已过）
    const dtstart = new Date(result.dtstart!)
    expect(dtstart.getHours()).toBe(14)
    expect(dtstart.getDate()).toBe(21)
  })

  it('每月 15 号 09:00 → FREQ=MONTHLY;BYMONTHDAY=15', () => {
    const now = new Date('2026-06-20T08:00:00')
    const result = buildRrule(
      { kind: 'monthly', dayOfMonth: 15, time: { hour: 9, minute: 0 } },
      now,
    )

    expect(result.recurrenceRule).toContain('FREQ=MONTHLY')
    expect(result.recurrenceRule).toContain('BYMONTHDAY=15')
    expect(result.dtstart).not.toBeNull()
  })

  it('时间已过时 dtstart 取明天', () => {
    const now = new Date('2026-06-20T23:30:00')
    const result = buildRrule({ kind: 'daily', time: { hour: 9, minute: 0 } }, now)

    const dtstart = new Date(result.dtstart!)
    expect(dtstart.getDate()).toBe(21) // 明天
    expect(dtstart.getHours()).toBe(9)
  })

  it('时间未过时 dtstart 取今天', () => {
    const now = new Date('2026-06-20T08:00:00')
    const result = buildRrule({ kind: 'daily', time: { hour: 9, minute: 0 } }, now)

    const dtstart = new Date(result.dtstart!)
    expect(dtstart.getDate()).toBe(20) // 今天
    expect(dtstart.getHours()).toBe(9)
  })

  it('刚好等于当前时间时 dtstart 取明天（<= now 视为已过）', () => {
    const now = new Date('2026-06-20T09:00:00')
    const result = buildRrule({ kind: 'daily', time: { hour: 9, minute: 0 } }, now)

    const dtstart = new Date(result.dtstart!)
    expect(dtstart.getDate()).toBe(21) // 明天
  })

  it('dtstart 不能早于 now - 1 天', () => {
    const now = new Date('2026-06-20T09:00:00')
    const result = buildRrule({ kind: 'daily', time: { hour: 9, minute: 0 } }, now)

    const oneDayMs = 24 * 60 * 60 * 1000
    expect(result.dtstart!).toBeGreaterThanOrEqual(now.getTime() - oneDayMs)
  })
})

// ─── describeRrule ───────────────────────────────────────────────────

describe('describeRrule', () => {
  it('null → "手动触发"', () => {
    expect(describeRrule(null, null)).toBe('手动触发')
  })

  it('recurrenceRule 为 null 但 dtstart 不为 null → "手动触发"', () => {
    expect(describeRrule(null, Date.now())).toBe('手动触发')
  })

  it('每天 09:00', () => {
    // 构造一个 dtstart 对应本地 09:00
    const local = new Date('2026-06-20T09:00:00')
    const dtstart = local.getTime()
    expect(describeRrule('FREQ=DAILY', dtstart)).toBe('每天 09:00')
  })

  it('每周一、三、五 14:00', () => {
    const local = new Date('2026-06-20T14:00:00')
    const dtstart = local.getTime()
    expect(describeRrule('FREQ=WEEKLY;BYDAY=MO,WE,FR', dtstart)).toBe('每周一、周三、周五 14:00')
  })

  it('工作日 09:00', () => {
    const local = new Date('2026-06-20T09:00:00')
    const dtstart = local.getTime()
    expect(describeRrule('FREQ=WEEKLY;BYDAY=MO,TU,WE,TH,FR', dtstart)).toBe(
      '每周一、周二、周三、周四、周五 09:00',
    )
  })

  it('每月 15 号 09:00', () => {
    const local = new Date('2026-06-20T09:00:00')
    const dtstart = local.getTime()
    expect(describeRrule('FREQ=MONTHLY;BYMONTHDAY=15', dtstart)).toBe('每月 15 号 09:00')
  })

  it('非法 RRULE → "自定义规则"', () => {
    expect(describeRrule('INVALID_RULE', Date.now())).toBe('自定义规则')
  })

  it('FREQ=HOURLY → "每小时"', () => {
    const local = new Date('2026-06-20T09:00:00')
    expect(describeRrule('FREQ=HOURLY', local.getTime())).toBe('每小时')
  })

  it('FREQ=HOURLY;INTERVAL=2 → "每 2 小时"', () => {
    const local = new Date('2026-06-20T09:00:00')
    expect(describeRrule('FREQ=HOURLY;INTERVAL=2', local.getTime())).toBe('每 2 小时')
  })

  it('dtstart 显示用户本地时间', () => {
    // dtstart 是 UTC，但 describeRrule 应显示本地时间
    // 在 UTC+8 环境下，UTC 01:00 = 本地 09:00
    const utc1am = new Date('2026-06-20T01:00:00Z')
    const result = describeRrule('FREQ=DAILY', utc1am.getTime())
    // 本地时间应该是 09:00（UTC+8）
    expect(result).toContain('09:00')
  })
})

// ─── localToDtstart / dtstartToLocalTime ─────────────────────────────

describe('localToDtstart', () => {
  it('正确转换本地时间到 UTC epoch ms', () => {
    const date = new Date('2026-06-20')
    const time: LocalTime = { hour: 9, minute: 30 }
    const result = localToDtstart(date, time)

    const d = new Date(result)
    expect(d.getHours()).toBe(9)
    expect(d.getMinutes()).toBe(30)
    expect(d.getFullYear()).toBe(2026)
    expect(d.getMonth()).toBe(5) // June = 5
    expect(d.getDate()).toBe(20)
  })

  it('午夜时间 00:00', () => {
    const date = new Date('2026-06-20')
    const time: LocalTime = { hour: 0, minute: 0 }
    const result = localToDtstart(date, time)

    const d = new Date(result)
    expect(d.getHours()).toBe(0)
    expect(d.getMinutes()).toBe(0)
  })

  it('深夜时间 23:59', () => {
    const date = new Date('2026-06-20')
    const time: LocalTime = { hour: 23, minute: 59 }
    const result = localToDtstart(date, time)

    const d = new Date(result)
    expect(d.getHours()).toBe(23)
    expect(d.getMinutes()).toBe(59)
  })
})

describe('dtstartToLocalTime', () => {
  it('正确转换 UTC epoch ms 到本地时间', () => {
    const local = new Date('2026-06-20T09:30:00')
    const result = dtstartToLocalTime(local.getTime())

    expect(result.hour).toBe(9)
    expect(result.minute).toBe(30)
  })

  it('午夜时间', () => {
    const local = new Date('2026-06-20T00:00:00')
    const result = dtstartToLocalTime(local.getTime())

    expect(result.hour).toBe(0)
    expect(result.minute).toBe(0)
  })
})

// ─── classifyRrule ───────────────────────────────────────────────────

describe('classifyRrule', () => {
  it('null → "manual"', () => {
    expect(classifyRrule(null, null)).toBe('manual')
  })

  it('recurrenceRule 为 null 但 dtstart 不为 null → "manual"', () => {
    expect(classifyRrule(null, Date.now())).toBe('manual')
  })

  it('FREQ=HOURLY → "hourly"', () => {
    const local = new Date('2026-06-20T09:00:00')
    expect(classifyRrule('FREQ=HOURLY', local.getTime())).toBe('hourly')
  })

  it('FREQ=DAILY → "daily"', () => {
    const local = new Date('2026-06-20T09:00:00')
    expect(classifyRrule('FREQ=DAILY', local.getTime())).toBe('daily')
  })

  it('FREQ=WEEKLY;BYDAY=MO,TU,WE,TH,FR → "weekdays"', () => {
    const local = new Date('2026-06-20T09:00:00')
    expect(classifyRrule('FREQ=WEEKLY;BYDAY=MO,TU,WE,TH,FR', local.getTime())).toBe('weekdays')
  })

  it('FREQ=WEEKLY;BYDAY=MO,WE,FR → "weekly"', () => {
    const local = new Date('2026-06-20T14:00:00')
    expect(classifyRrule('FREQ=WEEKLY;BYDAY=MO,WE,FR', local.getTime())).toBe('weekly')
  })

  it('FREQ=WEEKLY 无 BYDAY → "weekly"', () => {
    const local = new Date('2026-06-20T09:00:00')
    expect(classifyRrule('FREQ=WEEKLY', local.getTime())).toBe('weekly')
  })

  it('FREQ=MONTHLY;BYMONTHDAY=15 → "monthly"', () => {
    const local = new Date('2026-06-20T09:00:00')
    expect(classifyRrule('FREQ=MONTHLY;BYMONTHDAY=15', local.getTime())).toBe('monthly')
  })

  it('FREQ=YEARLY → "yearly"', () => {
    const local = new Date('2026-06-20T09:00:00')
    expect(classifyRrule('FREQ=YEARLY', local.getTime())).toBe('yearly')
  })

  it('非法 RRULE → "custom"', () => {
    expect(classifyRrule('INVALID_RULE', Date.now())).toBe('custom')
  })
})

describe('localToDtstart ↔ dtstartToLocalTime 往返一致性', () => {
  it('往返后还原原 time', () => {
    const date = new Date('2026-06-20')
    const original: LocalTime = { hour: 14, minute: 30 }

    const dtstart = localToDtstart(date, original)
    const restored = dtstartToLocalTime(dtstart)

    expect(restored).toEqual(original)
  })

  it('多组时间往返一致', () => {
    const times: LocalTime[] = [
      { hour: 0, minute: 0 },
      { hour: 6, minute: 15 },
      { hour: 12, minute: 0 },
      { hour: 18, minute: 45 },
      { hour: 23, minute: 59 },
    ]

    const date = new Date('2026-06-20')
    for (const time of times) {
      const dtstart = localToDtstart(date, time)
      const restored = dtstartToLocalTime(dtstart)
      expect(restored).toEqual(time)
    }
  })
})
