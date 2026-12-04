/**
 * rrule-draft.test.ts — RRuleDraft 数据层单元测试
 *
 * 覆盖：draftToRrule、rruleToDraft、draftToSummary、validateDraft、switchFreq、createDefaultDraft
 */

import { describe, expect, it } from 'vitest'
import {
  createDefaultDraft,
  draftToRrule,
  draftToSummary,
  FREQ_CONFIG,
  type RRuleDraft,
  rruleToDraft,
  switchFreq,
  validateDraft,
  WEEKDAY_LABELS,
  WEEKDAYS,
} from '@/lib/rrule-draft'
import { deviceTimeZone } from '@/lib/timezone'

// ─── createDefaultDraft ──────────────────────────────────────────────

describe('createDefaultDraft', () => {
  it('默认为每小时一次，永不结束', () => {
    const draft = createDefaultDraft()
    expect(draft.kind).toBe('hourly')
    if (draft.kind !== 'hourly') return
    expect(draft.interval).toBe(1)
    expect(draft.end.kind).toBe('never')
  })
})

// ─── draftToRrule ────────────────────────────────────────────────────

describe('draftToRrule', () => {
  it('手动触发 → { null, null }', () => {
    const draft: RRuleDraft = { kind: 'manual' }
    const result = draftToRrule(draft)
    expect(result).toEqual({ recurrenceRule: null, dtstart: null })
  })

  it('每 30 分钟 → FREQ=MINUTELY;INTERVAL=30', () => {
    const draft: RRuleDraft = {
      kind: 'minutely',
      interval: 30,
      end: { kind: 'never' },
    }
    const result = draftToRrule(draft)
    expect(result.recurrenceRule).toBe('FREQ=MINUTELY;INTERVAL=30')
  })

  it('每 2 小时 → FREQ=HOURLY;INTERVAL=2', () => {
    const draft: RRuleDraft = {
      kind: 'hourly',
      interval: 2,
      end: { kind: 'never' },
    }
    const result = draftToRrule(draft)
    expect(result.recurrenceRule).toBe('FREQ=HOURLY;INTERVAL=2')
  })

  it('每 3 天 09:00 → FREQ=DAILY;INTERVAL=3', () => {
    const now = new Date('2026-06-20T10:00:00')
    const draft: RRuleDraft = {
      kind: 'daily',
      interval: 3,
      time: { hour: 9, minute: 0 },
      end: { kind: 'never' },
    }
    const result = draftToRrule(draft, deviceTimeZone(), now)
    expect(result.recurrenceRule).toBe('FREQ=DAILY;INTERVAL=3')
    expect(result.dtstart).not.toBeNull()
    // dtstart 应为本地时间明天 09:00
    const dtstart = new Date(result.dtstart!)
    expect(dtstart.getHours()).toBe(9)
    expect(dtstart.getDate()).toBe(21)
  })

  it('每周一、三 09:00 → FREQ=WEEKLY;BYDAY=MO,WE', () => {
    const draft: RRuleDraft = {
      kind: 'weekly',
      interval: 1,
      weekdays: ['MO', 'WE'],
      time: { hour: 9, minute: 0 },
      end: { kind: 'never' },
    }
    const result = draftToRrule(draft)
    expect(result.recurrenceRule).toBe('FREQ=WEEKLY;BYDAY=MO,WE')
  })

  it('每月 1 号、15 号 → FREQ=MONTHLY;BYMONTHDAY=1,15', () => {
    const draft: RRuleDraft = {
      kind: 'monthly',
      interval: 1,
      daysOfMonth: [1, 15],
      time: { hour: 9, minute: 0 },
      end: { kind: 'never' },
    }
    const result = draftToRrule(draft)
    expect(result.recurrenceRule).toBe('FREQ=MONTHLY;BYMONTHDAY=1,15')
  })

  it('每月最后一天 → FREQ=MONTHLY;BYMONTHDAY=-1', () => {
    const draft: RRuleDraft = {
      kind: 'monthly',
      interval: 1,
      daysOfMonth: [-1],
      time: { hour: 9, minute: 0 },
      end: { kind: 'never' },
    }
    const result = draftToRrule(draft)
    expect(result.recurrenceRule).toBe('FREQ=MONTHLY;BYMONTHDAY=-1')
  })

  it('结束于 N 次 → COUNT=N', () => {
    const draft: RRuleDraft = {
      kind: 'daily',
      interval: 1,
      time: { hour: 9, minute: 0 },
      end: { kind: 'count', count: 10 },
    }
    const result = draftToRrule(draft)
    expect(result.recurrenceRule).toBe('FREQ=DAILY;COUNT=10')
  })

  it('结束于指定日期 → UNTIL=YYYYMMDDTHHMMSSZ', () => {
    const draft: RRuleDraft = {
      kind: 'daily',
      interval: 1,
      time: { hour: 9, minute: 0 },
      end: { kind: 'until', date: Date.parse('2026-12-31T00:00:00Z') },
    }
    const result = draftToRrule(draft)
    expect(result.recurrenceRule).toContain('UNTIL=')
    // UNTIL 是 UTC ISO8601 格式：YYYYMMDDTHHMMSSZ
    expect(result.recurrenceRule).toMatch(/UNTIL=\d{8}T\d{6}Z/)
  })
})

// ─── rruleToDraft（反向解析） ─────────────────────────────────────

describe('rruleToDraft', () => {
  it('null → manual', () => {
    const draft = rruleToDraft(null, null)
    expect(draft.kind).toBe('manual')
  })

  it('FREQ=MINUTELY;INTERVAL=30 → minutely interval=30', () => {
    const now = new Date('2026-06-20T10:00:00')
    const result = draftToRrule(
      { kind: 'minutely', interval: 30, end: { kind: 'never' } },
      deviceTimeZone(),
      now,
    )
    const draft = rruleToDraft(result.recurrenceRule, result.dtstart, deviceTimeZone(), now)
    expect(draft.kind).toBe('minutely')
    if (draft.kind !== 'minutely') return
    expect(draft.interval).toBe(30)
    expect(draft.end.kind).toBe('never')
  })

  it('FREQ=DAILY;INTERVAL=3 → daily interval=3', () => {
    const now = new Date('2026-06-20T10:00:00')
    const result = draftToRrule(
      {
        kind: 'daily',
        interval: 3,
        time: { hour: 9, minute: 0 },
        end: { kind: 'never' },
      },
      deviceTimeZone(),
      now,
    )
    const draft = rruleToDraft(result.recurrenceRule, result.dtstart, deviceTimeZone(), now)
    expect(draft.kind).toBe('daily')
    if (draft.kind !== 'daily') return
    expect(draft.interval).toBe(3)
    expect(draft.time).toEqual({ hour: 9, minute: 0 })
  })

  it('FREQ=WEEKLY;BYDAY=MO,WE → weekly weekdays=[MO,WE]', () => {
    const now = new Date('2026-06-20T10:00:00')
    const result = draftToRrule(
      {
        kind: 'weekly',
        interval: 1,
        weekdays: ['MO', 'WE'],
        time: { hour: 9, minute: 0 },
        end: { kind: 'never' },
      },
      deviceTimeZone(),
      now,
    )
    const draft = rruleToDraft(result.recurrenceRule, result.dtstart, deviceTimeZone(), now)
    expect(draft.kind).toBe('weekly')
    if (draft.kind !== 'weekly') return
    expect(draft.weekdays).toEqual(['MO', 'WE'])
  })

  it('FREQ=MONTHLY;BYMONTHDAY=-1 → monthly daysOfMonth=[-1]', () => {
    const now = new Date('2026-06-20T10:00:00')
    const result = draftToRrule(
      {
        kind: 'monthly',
        interval: 1,
        daysOfMonth: [-1],
        time: { hour: 9, minute: 0 },
        end: { kind: 'never' },
      },
      deviceTimeZone(),
      now,
    )
    const draft = rruleToDraft(result.recurrenceRule, result.dtstart, deviceTimeZone(), now)
    expect(draft.kind).toBe('monthly')
    if (draft.kind !== 'monthly') return
    expect(draft.daysOfMonth).toEqual([-1])
  })

  it('FREQ=DAILY;COUNT=10 → daily end.count=10', () => {
    const now = new Date('2026-06-20T10:00:00')
    const result = draftToRrule(
      {
        kind: 'daily',
        interval: 1,
        time: { hour: 9, minute: 0 },
        end: { kind: 'count', count: 10 },
      },
      deviceTimeZone(),
      now,
    )
    const draft = rruleToDraft(result.recurrenceRule, result.dtstart, deviceTimeZone(), now)
    if (draft.kind !== 'daily' || draft.end.kind !== 'count') {
      expect.fail('draft shape mismatched')
      return
    }
    expect(draft.end.count).toBe(10)
  })

  it('draftToRrule ↔ rruleToDraft 往返一致性（多种频率）', () => {
    const now = new Date('2026-06-20T10:00:00')
    const cases: RRuleDraft[] = [
      { kind: 'minutely', interval: 15, end: { kind: 'never' } },
      { kind: 'hourly', interval: 2, end: { kind: 'never' } },
      {
        kind: 'daily',
        interval: 1,
        time: { hour: 9, minute: 30 },
        end: { kind: 'never' },
      },
      {
        kind: 'weekly',
        interval: 1,
        weekdays: ['MO', 'WE', 'FR'],
        time: { hour: 14, minute: 0 },
        end: { kind: 'never' },
      },
      {
        kind: 'monthly',
        interval: 1,
        daysOfMonth: [1, 15, -1],
        time: { hour: 0, minute: 0 },
        end: { kind: 'never' },
      },
    ]
    for (const original of cases) {
      const built = draftToRrule(original, deviceTimeZone(), now)
      const restored = rruleToDraft(built.recurrenceRule, built.dtstart, deviceTimeZone(), now)
      expect(restored).toEqual(original)
    }
  })
})

// ─── draftToSummary ──────────────────────────────────────────────────

describe('draftToSummary', () => {
  it('manual → 手动触发', () => {
    expect(draftToSummary({ kind: 'manual' })).toBe('手动触发')
  })

  it('minutely → 每 30 分钟', () => {
    expect(draftToSummary({ kind: 'minutely', interval: 30, end: { kind: 'never' } })).toBe(
      '每 30 分钟',
    )
  })

  it('hourly interval=1 → 每小时', () => {
    expect(draftToSummary({ kind: 'hourly', interval: 1, end: { kind: 'never' } })).toBe('每小时')
  })

  it('daily interval=1 time=09:00 → 每天 09:00', () => {
    expect(
      draftToSummary({
        kind: 'daily',
        interval: 1,
        time: { hour: 9, minute: 0 },
        end: { kind: 'never' },
      }),
    ).toBe('每天 09:00')
  })

  it('weekly interval=2 weekdays=[MO,WE] → 每 2 周的周一、周三 09:00', () => {
    expect(
      draftToSummary({
        kind: 'weekly',
        interval: 2,
        weekdays: ['MO', 'WE'],
        time: { hour: 9, minute: 0 },
        end: { kind: 'never' },
      }),
    ).toBe('每 2 周的周一、周三 09:00')
  })

  it('monthly interval=1 daysOfMonth=[1,-1] → 每月 1、-1 号 09:00', () => {
    expect(
      draftToSummary({
        kind: 'monthly',
        interval: 1,
        daysOfMonth: [1, -1],
        time: { hour: 9, minute: 0 },
        end: { kind: 'never' },
      }),
    ).toBe('每月 1、-1 号 09:00')
  })

  it('daily count=10：short 只给频率，full 追加结束条件', () => {
    const draft: RRuleDraft = {
      kind: 'daily',
      interval: 1,
      time: { hour: 9, minute: 0 },
      end: { kind: 'count', count: 10 },
    }
    expect(draftToSummary(draft)).toBe('每天 09:00')
    expect(draftToSummary(draft, 'full')).toBe('每天 09:00，重复 10 次后结束')
  })

  it('daily until：full 给出结束日期', () => {
    const draft: RRuleDraft = {
      kind: 'daily',
      interval: 1,
      time: { hour: 9, minute: 0 },
      end: { kind: 'until', date: Date.parse('2026-12-31T00:00:00Z') },
    }
    expect(draftToSummary(draft, 'full')).toMatch(/每天 09:00，.+后结束/)
  })
})

// ─── validateDraft ───────────────────────────────────────────────────

describe('validateDraft', () => {
  it('manual → null', () => {
    expect(validateDraft({ kind: 'manual' })).toBeNull()
  })

  it('weekly 无星期 → 错误', () => {
    const draft: RRuleDraft = {
      kind: 'weekly',
      interval: 1,
      weekdays: [],
      time: { hour: 9, minute: 0 },
      end: { kind: 'never' },
    }
    expect(validateDraft(draft)).toBe('请至少选择一个星期')
  })

  it('monthly 无日期 → 错误', () => {
    const draft: RRuleDraft = {
      kind: 'monthly',
      interval: 1,
      daysOfMonth: [],
      time: { hour: 9, minute: 0 },
      end: { kind: 'never' },
    }
    expect(validateDraft(draft)).toBe('请至少选择一个日期')
  })

  it('monthly daysOfMonth 含 0 → 错误', () => {
    const draft: RRuleDraft = {
      kind: 'monthly',
      interval: 1,
      daysOfMonth: [0],
      time: { hour: 9, minute: 0 },
      end: { kind: 'never' },
    }
    expect(validateDraft(draft)).toBe('日期 0 号 不合法')
  })

  it('monthly daysOfMonth 含超出范围值 → 错误', () => {
    const draft: RRuleDraft = {
      kind: 'monthly',
      interval: 1,
      daysOfMonth: [32],
      time: { hour: 9, minute: 0 },
      end: { kind: 'never' },
    }
    expect(validateDraft(draft)).toBe('日期 32 号 不合法')
  })

  it('monthly daysOfMonth 含重复值 → 错误', () => {
    const draft: RRuleDraft = {
      kind: 'monthly',
      interval: 1,
      daysOfMonth: [1, 1, 15, 15],
      time: { hour: 9, minute: 0 },
      end: { kind: 'never' },
    }
    expect(validateDraft(draft)).toBe('日期不能重复')
  })

  it('count < 1 → 错误', () => {
    const draft: RRuleDraft = {
      kind: 'daily',
      interval: 1,
      time: { hour: 9, minute: 0 },
      end: { kind: 'count', count: 0 },
    }
    expect(validateDraft(draft)).toBe('重复次数必须 ≥ 1')
  })

  it('合法 daily → null', () => {
    const draft: RRuleDraft = {
      kind: 'daily',
      interval: 1,
      time: { hour: 9, minute: 0 },
      end: { kind: 'never' },
    }
    expect(validateDraft(draft)).toBeNull()
  })
})

// ─── switchFreq ──────────────────────────────────────────────────────

describe('switchFreq', () => {
  it('hourly → daily 补全 time 默认 09:00', () => {
    const src: RRuleDraft = {
      kind: 'hourly',
      interval: 2,
      end: { kind: 'never' },
    }
    const switched = switchFreq(src, 'daily')
    expect(switched).toEqual({
      kind: 'daily',
      interval: 2,
      time: { hour: 9, minute: 0 },
      end: { kind: 'never' },
    })
  })

  it('daily → weekly 用今天星期补默认', () => {
    const src: RRuleDraft = {
      kind: 'daily',
      interval: 1,
      time: { hour: 9, minute: 0 },
      end: { kind: 'never' },
    }
    // 2026-06-20 是周六
    const switched = switchFreq(src, 'weekly', new Date('2026-06-20T10:00:00'))
    expect(switched.kind).toBe('weekly')
    if (switched.kind !== 'weekly') return
    expect(switched.weekdays).toEqual(['SA'])
    expect(switched.time).toEqual({ hour: 9, minute: 0 })
  })

  it('manual → minutely 补 interval=1 never', () => {
    const switched = switchFreq({ kind: 'manual' }, 'minutely')
    expect(switched).toEqual({
      kind: 'minutely',
      interval: 1,
      end: { kind: 'never' },
    })
  })

  it('保留 interval / end 字段', () => {
    const src: RRuleDraft = {
      kind: 'hourly',
      interval: 3,
      end: { kind: 'count', count: 5 },
    }
    const switched = switchFreq(src, 'daily')
    if (switched.kind !== 'daily' || switched.end.kind !== 'count') {
      expect.fail('shape mismatched')
      return
    }
    expect(switched.interval).toBe(3)
    expect(switched.end.count).toBe(5)
  })
})

// ─── Constants ───────────────────────────────────────────────────────

describe('Constants', () => {
  it('WEEKDAYS 按周一到周日排列', () => {
    expect(WEEKDAYS).toEqual(['MO', 'TU', 'WE', 'TH', 'FR', 'SA', 'SU'])
  })

  it('WEEKDAY_LABELS 中文映射', () => {
    expect(WEEKDAY_LABELS.MO).toBe('一')
    expect(WEEKDAY_LABELS.SU).toBe('日')
  })

  it('FREQ_CONFIG 含 5 种频率', () => {
    expect(FREQ_CONFIG.minutely).toBeDefined()
    expect(FREQ_CONFIG.hourly).toBeDefined()
    expect(FREQ_CONFIG.daily).toBeDefined()
    expect(FREQ_CONFIG.weekly).toBeDefined()
    expect(FREQ_CONFIG.monthly).toBeDefined()
  })
})
