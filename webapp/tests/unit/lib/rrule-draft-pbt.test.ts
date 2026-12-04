/**
 * rrule-draft PBT — 用 fast-check 验证 RRuleDraft ↔ RRULE 双向转换的 round-trip 属性
 *
 * 核心被测函数：
 * - draftToRrule: RRuleDraft → { recurrenceRule, dtstart }
 * - rruleToDraft: { recurrenceRule, dtstart } → RRuleDraft
 *
 * Round-trip 不要求完全相等（dtstart 会推进、INTERVAL=1 省略），
 * 只验证语义等价：相同 kind、相同 interval、相同 freq-specific 字段、相同 end 类型。
 */
import fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import {
  createDefaultDraft,
  draftToRrule,
  type RecurrenceEnd,
  type RRuleDraft,
  rruleToDraft,
  switchFreq,
  validateDraft,
} from '@/lib/rrule-draft'
import type { LocalTime } from '@/lib/rrule-utils'
import { deviceTimeZone } from '@/lib/timezone'

// ─── fast-check arbitraries ────────────────────────────────────────────

/** 频率类型 */
const freqArb = fc.oneof(
  fc.constant('minutely' as const),
  fc.constant('hourly' as const),
  fc.constant('daily' as const),
  fc.constant('weekly' as const),
  fc.constant('monthly' as const),
)

/** interval：1-30 的正整数 */
const intervalArb = fc.integer({ min: 1, max: 30 })

/** 一天中的时间 */
const localTimeArb = fc.record<LocalTime>({
  hour: fc.integer({ min: 0, max: 23 }),
  minute: fc.integer({ min: 0, max: 59 }),
})

/** 星期几 */
const weekdayArb = fc.constantFrom('MO', 'TU', 'WE', 'TH', 'FR', 'SA', 'SU' as const)

/** 每周天数集合（1-7 个不重复） */
const weekdaysArb = fc
  .set(weekdayArb, { minLength: 1, maxLength: 7, compare: (a, b) => a === b })
  .map((s) =>
    [...s].sort(
      (a, b) =>
        ['MO', 'TU', 'WE', 'TH', 'FR', 'SA', 'SU'].indexOf(a) -
        ['MO', 'TU', 'WE', 'TH', 'FR', 'SA', 'SU'].indexOf(b),
    ),
  )

/** 每月日期（-31 到 31，不含 0） */
const dayOfMonthArb = fc.integer({ min: -31, max: 31 }).filter((d) => d !== 0)

/** 每月日期列表（1-5 个） */
const daysOfMonthArb = fc
  .set(dayOfMonthArb, { minLength: 1, maxLength: 5, compare: (a, b) => a === b })
  .map((s) => [...s])

/** 结束条件 */
const endArb = fc.oneof(
  fc.constant({ kind: 'never' as const }),
  fc.record<RecurrenceEnd & { kind: 'count'; count: number }>({
    kind: fc.constant('count' as const),
    count: fc.integer({ min: 1, max: 100 }),
  }),
  fc.record<RecurrenceEnd & { kind: 'until'; date: number }>({
    kind: fc.constant('until' as const),
    date: fc.integer({ min: 1e12, max: 2e12 }),
  }),
)

/** 带固定 now 的引用时间 */
const fixedNow = new Date('2026-06-20T12:00:00Z')

// ─── helpers ───────────────────────────────────────────────────────────

/** 比较两个 RecurrenceEnd 是否语义相等 */
function endsEqual(a: RecurrenceEnd, b: RecurrenceEnd): boolean {
  if (a.kind !== b.kind) return false
  if (a.kind === 'count' && b.kind === 'count') return a.count === b.count
  if (a.kind === 'until' && b.kind === 'until') {
    // UNTIL 是「结束日期当天 23:59:59」，按日历日比较（回填到日期选择器是当天正午）。
    const left = new Date(a.date)
    const right = new Date(b.date)
    return (
      left.getFullYear() === right.getFullYear() &&
      left.getMonth() === right.getMonth() &&
      left.getDate() === right.getDate()
    )
  }
  return true
}

/** 标准化 weekday 排序（MO..SU） */
const WEEKDAY_ORDER = ['MO', 'TU', 'WE', 'TH', 'FR', 'SA', 'SU']
function sortedWeekdays(days: string[]): string[] {
  return [...days].sort((a, b) => WEEKDAY_ORDER.indexOf(a) - WEEKDAY_ORDER.indexOf(b))
}

// ─── 测试 ──────────────────────────────────────────────────────────────

describe('rrule-draft — PBT', () => {
  // 属性 1: draft → rrule → draft round-trip 语义一致
  it('draftToRrule → rruleToDraft round-trip 语义一致', () => {
    fc.assert(
      fc.property(
        freqArb,
        intervalArb,
        weekdaysArb,
        daysOfMonthArb,
        localTimeArb,
        endArb,
        (freq, interval, weekdays, daysOfMonth, time, end) => {
          // 构造合法 draft
          let draft: RRuleDraft
          switch (freq) {
            case 'minutely':
              draft = { kind: 'minutely', interval, end }
              break
            case 'hourly':
              draft = { kind: 'hourly', interval, end }
              break
            case 'daily':
              draft = { kind: 'daily', interval, time, end }
              break
            case 'weekly':
              draft = { kind: 'weekly', interval, weekdays, time, end }
              break
            case 'monthly':
              draft = { kind: 'monthly', interval, daysOfMonth, time, end }
              break
          }

          // validateDraft 应通过
          if (validateDraft(draft)) return true // 跳过不合法的 draft

          // round-trip
          const built = draftToRrule(draft, deviceTimeZone(), fixedNow)
          if (!built.recurrenceRule || built.dtstart === null) {
            // 合法 draft（非 manual）应始终生成有效的 rrule
            return false
          }

          const restored = rruleToDraft(
            built.recurrenceRule,
            built.dtstart,
            deviceTimeZone(),
            fixedNow,
          )

          // 验证语义等价
          if (restored.kind !== draft.kind) return false

          // interval
          const restoredInterval = restored.kind === 'manual' ? 1 : restored.interval
          if (restoredInterval !== interval) return false

          // end
          const restoredEnd = restored.kind === 'manual' ? { kind: 'never' as const } : restored.end
          if (!endsEqual(end, restoredEnd)) return false

          // freq-specific 字段
          if (draft.kind === 'weekly' && restored.kind === 'weekly') {
            if (
              sortedWeekdays(restored.weekdays).join(',') !==
              sortedWeekdays(draft.weekdays).join(',')
            ) {
              return false
            }
          }
          if (draft.kind === 'monthly' && restored.kind === 'monthly') {
            const sortedDraft = [...draft.daysOfMonth].sort((a, b) => a - b)
            const sortedRestored = [...restored.daysOfMonth].sort((a, b) => a - b)
            if (sortedDraft.join(',') !== sortedRestored.join(',')) return false
          }

          return true
        },
      ),
      { numRuns: 2000 },
    )
  })

  // 属性 2: draftToRrule 对相同输入产生相同输出（确定性）
  it('draftToRrule 是确定性的', () => {
    fc.assert(
      fc.property(freqArb, intervalArb, localTimeArb, endArb, (freq, interval, time, end) => {
        let draft: RRuleDraft
        switch (freq) {
          case 'minutely':
            draft = { kind: 'minutely', interval, end }
            break
          case 'hourly':
            draft = { kind: 'hourly', interval, end }
            break
          case 'daily':
            draft = { kind: 'daily', interval, time, end }
            break
          case 'weekly':
            draft = { kind: 'weekly', interval, weekdays: ['MO', 'WE'], time, end }
            break
          case 'monthly':
            draft = { kind: 'monthly', interval, daysOfMonth: [1, 15], time, end }
            break
        }

        const r1 = draftToRrule(draft, deviceTimeZone(), fixedNow)
        const r2 = draftToRrule(draft, deviceTimeZone(), fixedNow)

        return r1.recurrenceRule === r2.recurrenceRule && r1.dtstart === r2.dtstart
      }),
      { numRuns: 500 },
    )
  })

  // 属性 3: 任何合法 draft 不导致 draftToRrule 抛异常
  it('draftToRrule 不抛异常（覆盖所有频率组合）', () => {
    fc.assert(
      fc.property(
        freqArb,
        intervalArb,
        weekdaysArb,
        daysOfMonthArb,
        localTimeArb,
        endArb,
        (freq, interval, weekdays, daysOfMonth, time, end) => {
          let draft: RRuleDraft
          switch (freq) {
            case 'minutely':
              draft = { kind: 'minutely', interval, end }
              break
            case 'hourly':
              draft = { kind: 'hourly', interval, end }
              break
            case 'daily':
              draft = { kind: 'daily', interval, time, end }
              break
            case 'weekly':
              draft = { kind: 'weekly', interval, weekdays, time, end }
              break
            case 'monthly':
              draft = { kind: 'monthly', interval, daysOfMonth, time, end }
              break
          }

          try {
            draftToRrule(draft, deviceTimeZone(), fixedNow)
            return true
          } catch {
            return false
          }
        },
      ),
      { numRuns: 2000 },
    )
  })

  // 属性 4: switchFreq 保留 interval 和 end
  it('switchFreq 保留 interval 和 end', () => {
    fc.assert(
      fc.property(
        fc.oneof(
          fc.constant('minutely' as const),
          fc.constant('hourly' as const),
          fc.constant('daily' as const),
        ),
        intervalArb,
        endArb,
        freqArb,
        (srcFreq, interval, end, targetFreq) => {
          const draft: RRuleDraft = { kind: srcFreq, interval, end } as RRuleDraft
          const switched = switchFreq(draft, targetFreq, fixedNow)

          if (switched.kind === 'manual') return false
          expect(switched.interval, `interval mismatch: ${srcFreq} → ${targetFreq}`).toBe(interval)

          if (!endsEqual(switched.end, end)) return false
          return true
        },
      ),
      { numRuns: 500 },
    )
  })

  // 属性 5: manual → draftToRrule 返回 null
  it('manual draft 返回 null recurrenceRule', () => {
    const result = draftToRrule({ kind: 'manual' })
    expect(result.recurrenceRule).toBeNull()
    expect(result.dtstart).toBeNull()
  })

  // 属性 6: createDefaultDraft 始终有效
  it('createDefaultDraft 的 round-trip 一致', () => {
    const draft = createDefaultDraft()
    const built = draftToRrule(draft, deviceTimeZone(), fixedNow)
    expect(built.recurrenceRule).not.toBeNull()
    const restored = rruleToDraft(built.recurrenceRule, built.dtstart, deviceTimeZone(), fixedNow)
    expect(restored.kind).toBe('hourly')
    if (restored.kind !== 'hourly') return
    expect(restored.interval).toBe(1)
    expect(restored.end.kind).toBe('never')
  })
})
