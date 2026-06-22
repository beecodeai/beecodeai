/**
 * recurring-rule.ts 单元测试
 *
 * 覆盖：
 * - buildFullRrule：拼接正确性
 * - calculateNextRunAt：各种 FREQ 场景
 * - advanceAndCalcNext：推进 dtstart 后语义不变
 * - 边界：COUNT 到期、UNTIL 到期、非法 RRULE
 */

import rrule from 'rrule'
import { describe, expect, it } from 'vitest'
import {
  advanceAndCalcNext,
  buildFullRrule,
  calculateNextRunAt,
} from '../../src/services/recurring-rule'

const { rrulestr } = rrule

describe('buildFullRrule', () => {
  it('拼接 dtstart + rrule 为完整 RRULE 字符串', () => {
    const dtstart = new Date('2026-06-20T01:00:00.000Z').getTime()
    const result = buildFullRrule('FREQ=DAILY', dtstart)
    expect(result).toBe('DTSTART:20260620T010000Z\nRRULE:FREQ=DAILY')
  })

  it('解析后 dtstart 和 freq 正确', () => {
    const dtstart = new Date('2026-06-20T09:30:00.000Z').getTime()
    const result = buildFullRrule('FREQ=WEEKLY;BYDAY=MO,WE,FR', dtstart)
    const rule = rrulestr(result)
    expect(rule.options.dtstart.toISOString()).toBe('2026-06-20T09:30:00.000Z')
    expect(rule.options.freq).toBe(2) // WEEKLY
  })
})

describe('calculateNextRunAt', () => {
  it('DAILY：返回明天的同一时刻', () => {
    const dtstart = new Date('2026-06-20T09:00:00.000Z').getTime()
    const now = new Date('2026-06-20T10:00:00.000Z').getTime() // 同一天但晚于 09:00
    const next = calculateNextRunAt('FREQ=DAILY', dtstart, now)
    expect(next).toBe(new Date('2026-06-21T09:00:00.000Z').getTime())
  })

  it('DAILY：当前时间早于 09:00 时，返回今天 09:00', () => {
    const dtstart = new Date('2026-06-20T09:00:00.000Z').getTime()
    const now = new Date('2026-06-20T08:00:00.000Z').getTime()
    const next = calculateNextRunAt('FREQ=DAILY', dtstart, now)
    expect(next).toBe(new Date('2026-06-20T09:00:00.000Z').getTime())
  })

  it('WEEKLY;BYDAY=MO,WE,FR：从周三算，返回周五', () => {
    const dtstart = new Date('2026-06-17T09:00:00.000Z').getTime() // 周三
    const now = new Date('2026-06-17T10:00:00.000Z').getTime() // 同一天但晚于 09:00
    const next = calculateNextRunAt('FREQ=WEEKLY;BYDAY=MO,WE,FR', dtstart, now)
    expect(next).toBe(new Date('2026-06-19T09:00:00.000Z').getTime()) // 周五
  })

  it('MONTHLY：每月固定日', () => {
    const dtstart = new Date('2026-01-15T09:00:00.000Z').getTime()
    const now = new Date('2026-06-20T10:00:00.000Z').getTime()
    const next = calculateNextRunAt('FREQ=MONTHLY', dtstart, now)
    expect(next).toBe(new Date('2026-07-15T09:00:00.000Z').getTime())
  })

  it('MINUTELY;INTERVAL=5：每 5 分钟', () => {
    const dtstart = new Date('2026-06-20T09:00:00.000Z').getTime()
    const now = new Date('2026-06-20T09:02:30.000Z').getTime()
    const next = calculateNextRunAt('FREQ=MINUTELY;INTERVAL=5', dtstart, now)
    expect(next).toBe(new Date('2026-06-20T09:05:00.000Z').getTime())
  })

  it('HOURLY：每小时', () => {
    const dtstart = new Date('2026-06-20T09:00:00.000Z').getTime()
    const now = new Date('2026-06-20T09:30:00.000Z').getTime()
    const next = calculateNextRunAt('FREQ=HOURLY', dtstart, now)
    expect(next).toBe(new Date('2026-06-20T10:00:00.000Z').getTime())
  })

  it('YEARLY：每年', () => {
    const dtstart = new Date('2026-06-20T09:00:00.000Z').getTime()
    const now = new Date('2026-06-20T10:00:00.000Z').getTime()
    const next = calculateNextRunAt('FREQ=YEARLY', dtstart, now)
    expect(next).toBe(new Date('2027-06-20T09:00:00.000Z').getTime())
  })

  it('COUNT 到期 → 返回 null', () => {
    const dtstart = new Date('2026-06-18T09:00:00.000Z').getTime()
    const now = new Date('2026-06-20T10:00:00.000Z').getTime()
    // dtstart 18日 + COUNT=2 → 18, 19 各一次，20 已无
    const next = calculateNextRunAt('FREQ=DAILY;COUNT=2', dtstart, now)
    expect(next).toBeNull()
  })

  it('UNTIL 到期 → 返回 null', () => {
    const dtstart = new Date('2026-06-18T09:00:00.000Z').getTime()
    const now = new Date('2026-06-20T10:00:00.000Z').getTime()
    // UNTIL=20260619T090000Z → 18, 19 各一次，20 已无
    const next = calculateNextRunAt('FREQ=DAILY;UNTIL=20260619T090000Z', dtstart, now)
    expect(next).toBeNull()
  })

  it('非法 RRULE → 返回 null', () => {
    const dtstart = Date.now()
    const next = calculateNextRunAt('FREQ=INVALID', dtstart, Date.now())
    expect(next).toBeNull()
  })
})

describe('advanceAndCalcNext', () => {
  it('推进 dtstart 到 next occurrence（性能保证）', () => {
    const dtstart = new Date('2026-06-20T09:00:00.000Z').getTime()
    const now = new Date('2026-06-20T10:00:00.000Z').getTime()
    const result = advanceAndCalcNext('FREQ=DAILY', dtstart, now)
    expect(result).not.toBeNull()
    expect(result!.newDtstart).toBe(new Date('2026-06-21T09:00:00.000Z').getTime())
    expect(result!.nextRunAt).toBe(new Date('2026-06-21T09:00:00.000Z').getTime())
  })

  it('推进 dtstart 后，再次计算结果一致（语义不变）', () => {
    const dtstart1 = new Date('2026-06-20T09:00:00.000Z').getTime()
    const now = new Date('2026-06-20T10:00:00.000Z').getTime()

    // 第一次推进
    const r1 = advanceAndCalcNext('FREQ=DAILY', dtstart1, now)
    expect(r1).not.toBeNull()

    // 用推进后的 dtstart 再算一次（模拟下次触发）
    const r2 = advanceAndCalcNext('FREQ=DAILY', r1!.newDtstart, r1!.nextRunAt! + 60_000)
    expect(r2).not.toBeNull()
    expect(r2!.newDtstart).toBe(new Date('2026-06-22T09:00:00.000Z').getTime())
  })

  it('MINUTELY;INTERVAL=5 推进 dtstart 后，下次 occurrence 一致', () => {
    const dtstart = new Date('2026-06-20T09:00:00.000Z').getTime()
    const now = new Date('2026-06-20T09:02:30.000Z').getTime()

    const r1 = advanceAndCalcNext('FREQ=MINUTELY;INTERVAL=5', dtstart, now)
    expect(r1).not.toBeNull()
    expect(r1!.nextRunAt).toBe(new Date('2026-06-20T09:05:00.000Z').getTime())

    // 用推进后的 dtstart 再算一次
    const r2 = advanceAndCalcNext(
      'FREQ=MINUTELY;INTERVAL=5',
      r1!.newDtstart,
      r1!.nextRunAt! + 60_000,
    )
    expect(r2!.nextRunAt).toBe(new Date('2026-06-20T09:10:00.000Z').getTime())
  })

  it('COUNT 到期 → nextRunAt=null，dtstart 保持不变', () => {
    const dtstart = new Date('2026-06-18T09:00:00.000Z').getTime()
    const now = new Date('2026-06-20T10:00:00.000Z').getTime()
    const result = advanceAndCalcNext('FREQ=DAILY;COUNT=2', dtstart, now)
    expect(result).not.toBeNull()
    expect(result!.newDtstart).toBe(dtstart) // 不变
    expect(result!.nextRunAt).toBeNull()
  })

  it('非法 RRULE → 返回 null', () => {
    const result = advanceAndCalcNext('FREQ=INVALID', Date.now(), Date.now())
    expect(result).toBeNull()
  })
})
