import { describe, expect, it } from 'vitest'
import {
  assertSupportedRecurrenceRule,
  nextOccurrence,
  normalizeRecurrenceRule,
  recurringCursor,
} from '../../src/recurrence.js'
import { wallPartsInZone, zonedWallToEpoch } from '../../src/timezone.js'

/** 某时区的墙上时间 → UTC epoch。 */
function wall(
  timeZone: string,
  year: number,
  month: number,
  day: number,
  hour: number,
  minute: number,
): number {
  return zonedWallToEpoch(timeZone, { year, month, day, hour, minute, second: 0 })
}

function iso(epoch: number | null): string | null {
  return epoch === null ? null : new Date(epoch).toISOString()
}

describe('timezone 换算（RFC 5545 Errata 4271）', () => {
  it('不存在墙钟：纽约 2026-03-08 02:30 落到 03:30 EDT（07:30Z）', () => {
    expect(iso(wall('America/New_York', 2026, 3, 8, 2, 30))).toBe('2026-03-08T07:30:00.000Z')
    expect(wallPartsInZone('America/New_York', Date.UTC(2026, 2, 8, 7, 30))).toMatchObject({
      hour: 3,
      minute: 30,
    })
  })

  it('重复墙钟：纽约 2026-11-01 01:30 取第一次（05:30Z）', () => {
    expect(iso(wall('America/New_York', 2026, 11, 1, 1, 30))).toBe('2026-11-01T05:30:00.000Z')
  })

  it('普通墙钟：上海与伦敦冬令时', () => {
    expect(iso(wall('Asia/Shanghai', 2026, 1, 5, 3, 0))).toBe('2026-01-04T19:00:00.000Z')
    expect(iso(wall('Europe/London', 2026, 1, 5, 0, 30))).toBe('2026-01-05T00:30:00.000Z')
    expect(iso(wall('Europe/London', 2026, 6, 22, 0, 30))).toBe('2026-06-21T23:30:00.000Z')
  })
})

describe('nextOccurrence', () => {
  it('上海每周一 03:00 按本地墙钟推进', () => {
    const schedule = {
      recurrenceRule: 'FREQ=WEEKLY;BYDAY=MO',
      dtstart: wall('Asia/Shanghai', 2026, 1, 5, 3, 0),
      timezone: 'Asia/Shanghai',
    }
    expect(iso(recurringCursor({ ...schedule, enabled: true }))).toBe('2026-01-04T19:00:00.000Z')
    expect(iso(nextOccurrence(schedule, schedule.dtstart))).toBe('2026-01-11T19:00:00.000Z')
  })

  it('纽约每周一 03:00 跨夏令时仍是本地 03:00', () => {
    const schedule = {
      recurrenceRule: 'FREQ=WEEKLY;BYDAY=MO',
      dtstart: wall('America/New_York', 2026, 3, 2, 3, 0),
      timezone: 'America/New_York',
    }
    expect(iso(schedule.dtstart)).toBe('2026-03-02T08:00:00.000Z')
    expect(iso(nextOccurrence(schedule, schedule.dtstart))).toBe('2026-03-09T07:00:00.000Z')
  })

  it('伦敦每周一 00:30 夏季是前一日 23:30Z', () => {
    const schedule = {
      recurrenceRule: 'FREQ=WEEKLY;BYDAY=MO',
      dtstart: wall('Europe/London', 2026, 6, 22, 0, 30),
      timezone: 'Europe/London',
    }
    expect(iso(schedule.dtstart)).toBe('2026-06-21T23:30:00.000Z')
    expect(iso(nextOccurrence(schedule, schedule.dtstart))).toBe('2026-06-28T23:30:00.000Z')
  })

  it('纽约每天 02:30 跨春季跳变：缺口那次落到 03:30 EDT', () => {
    const schedule = {
      recurrenceRule: 'FREQ=DAILY',
      dtstart: wall('America/New_York', 2026, 3, 7, 2, 30),
      timezone: 'America/New_York',
    }
    expect(iso(schedule.dtstart)).toBe('2026-03-07T07:30:00.000Z')
    expect(iso(nextOccurrence(schedule, schedule.dtstart))).toBe('2026-03-08T07:30:00.000Z')
  })

  it('每小时跨 2026-03-08 按 UTC 绝对间隔，严格 1 小时', () => {
    const dtstart = Date.UTC(2026, 2, 8, 6, 30)
    const schedule = {
      recurrenceRule: 'FREQ=HOURLY',
      dtstart,
      timezone: 'America/New_York',
    }
    let cursor = dtstart
    for (let step = 0; step < 4; step += 1) {
      cursor = nextOccurrence(schedule, cursor) as number
      expect(cursor - dtstart).toBe((step + 1) * 3_600_000)
    }
  })

  it('UNTIL 选 12/31：当天 09:00 必须触发', () => {
    const until = wall('America/New_York', 2026, 12, 31, 23, 59)
    const schedule = {
      recurrenceRule: `FREQ=DAILY;UNTIL=${new Date(until)
        .toISOString()
        .replace(/[-:]/g, '')
        .replace(/\.\d{3}/, '')}`,
      dtstart: wall('America/New_York', 2026, 12, 29, 9, 0),
      timezone: 'America/New_York',
    }
    const last = nextOccurrence(schedule, wall('America/New_York', 2026, 12, 30, 9, 0))
    expect(iso(last)).toBe('2026-12-31T14:00:00.000Z')
    expect(nextOccurrence(schedule, last as number)).toBeNull()
  })

  it('dtstart 与 BYDAY 不匹配时从下一个匹配日开始', () => {
    const schedule = {
      recurrenceRule: 'FREQ=WEEKLY;BYDAY=MO',
      // 2026-01-06 是周二
      dtstart: wall('Asia/Shanghai', 2026, 1, 6, 3, 0),
      timezone: 'Asia/Shanghai',
    }
    expect(iso(recurringCursor({ ...schedule, enabled: true }))).toBe('2026-01-11T19:00:00.000Z')
  })

  it('存量 BYHOUR 规则仍按规则触发（UTC 时区）', () => {
    const schedule = {
      recurrenceRule: 'FREQ=DAILY;BYHOUR=9;BYMINUTE=0',
      dtstart: Date.UTC(2026, 11, 3, 19, 57),
      timezone: 'UTC',
    }
    expect(iso(nextOccurrence(schedule, Date.UTC(2026, 11, 3, 20, 0)))).toBe(
      '2026-12-04T09:00:00.000Z',
    )
  })
})

describe('assertSupportedRecurrenceRule', () => {
  const now = Date.UTC(2026, 11, 1)
  const accept = (rule: string) =>
    expect(() => assertSupportedRecurrenceRule(rule, now)).not.toThrow()
  const reject = (rule: string, message: string) =>
    expect(() => assertSupportedRecurrenceRule(rule, now)).toThrowError(message)

  it('允许可视化构造器能表达的集合', () => {
    accept('FREQ=DAILY')
    accept('FREQ=MINUTELY;INTERVAL=30')
    accept('FREQ=WEEKLY;BYDAY=MO,WE,FR')
    accept('FREQ=MONTHLY;BYMONTHDAY=15,-1')
    accept('FREQ=DAILY;COUNT=10')
    accept('FREQ=DAILY;UNTIL=20261231T155959Z')
  })

  it('入库前统一大写（rrule 解析小写 BYDAY 会得到 null）', () => {
    expect(normalizeRecurrenceRule(' freq=daily;byday=mo ')).toBe('FREQ=DAILY;BYDAY=MO')
  })

  it('拒绝不支持的字段与频率', () => {
    reject('FREQ=DAILY;BYHOUR=9', '重复规则不支持 BYHOUR，触发时刻请用 dtstart 指定')
    reject('FREQ=YEARLY', '重复规则不支持该频率，只支持 MINUTELY、HOURLY、DAILY、WEEKLY、MONTHLY')
    reject('FREQ=SECONDLY', '重复规则不支持该频率，只支持 MINUTELY、HOURLY、DAILY、WEEKLY、MONTHLY')
    reject('FREQ=WEEKLY', '每周重复规则需要 BYDAY，例如 FREQ=WEEKLY;BYDAY=MO')
    reject('FREQ=MONTHLY', '每月重复规则需要 BYMONTHDAY，例如 FREQ=MONTHLY;BYMONTHDAY=15')
    reject('FREQ=DAILY;BYDAY=MO', 'BYDAY 只能用于 FREQ=WEEKLY')
    reject('FREQ=WEEKLY;BYMONTHDAY=1', 'BYMONTHDAY 只能用于 FREQ=MONTHLY')
    reject('FREQ=WEEKLY;BYDAY=1MO', 'BYDAY 只支持 MO、TU、WE、TH、FR、SA、SU')
    reject('FREQ=MONTHLY;BYMONTHDAY=-5', 'BYMONTHDAY 必须是 1~31 或 -1、-2')
    reject('FREQ=MONTHLY;BYMONTHDAY=0', 'BYMONTHDAY 必须是 1~31 或 -1、-2')
    reject('FREQ=WEEKLY;BYDAY=MO,MO', 'BYDAY 不能重复')
    reject('FREQ=DAILY;COUNT=1;UNTIL=20261231T155959Z', 'COUNT 和 UNTIL 只能设置一个')
    reject('FREQ=DAILY;INTERVAL=0', 'INTERVAL 必须是正整数')
    reject('FREQ=DAILY;UNTIL=20261231', 'UNTIL 必须是 UTC 时间，例如 UNTIL=20261231T000000Z')
    reject('FREQ=DAILY;UNTIL=20200101T000000Z', '结束日期不能早于今天')
    reject(
      'DTSTART:20260101T000000Z',
      '重复规则格式无效，只填 RRULE 内容，例如 FREQ=DAILY;INTERVAL=1',
    )
    reject(
      'FREQ=DAILY\nRRULE:FREQ=WEEKLY',
      '重复规则格式无效，只填 RRULE 内容，例如 FREQ=DAILY;INTERVAL=1',
    )
  })
})
