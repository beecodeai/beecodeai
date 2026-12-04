import { describe, expect, it } from 'vitest'
import { draftToRrule } from '@/lib/rrule-draft'
import { describeRrule, timeZoneSuffix } from '@/lib/rrule-utils'
import { deviceTimeZone, wallPartsInZone, zonedWallToEpoch } from '@/lib/timezone'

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

function iso(epoch: number): string {
  return new Date(epoch).toISOString()
}

describe('timezone 换算（与 server 同一组向量）', () => {
  it('不存在墙钟：纽约 2026-03-08 02:30 → 03:30 EDT（07:30Z）', () => {
    expect(iso(wall('America/New_York', 2026, 3, 8, 2, 30))).toBe('2026-03-08T07:30:00.000Z')
  })

  it('重复墙钟：纽约 2026-11-01 01:30 取第一次（05:30Z）', () => {
    expect(iso(wall('America/New_York', 2026, 11, 1, 1, 30))).toBe('2026-11-01T05:30:00.000Z')
  })

  it('上海与伦敦冬令时', () => {
    expect(iso(wall('Asia/Shanghai', 2026, 1, 5, 3, 0))).toBe('2026-01-04T19:00:00.000Z')
    expect(iso(wall('Europe/London', 2026, 1, 5, 0, 30))).toBe('2026-01-05T00:30:00.000Z')
    expect(iso(wall('Europe/London', 2026, 6, 22, 0, 30))).toBe('2026-06-21T23:30:00.000Z')
  })

  it('墙钟回读一致', () => {
    expect(wallPartsInZone('Asia/Shanghai', Date.UTC(2026, 0, 4, 19, 0))).toMatchObject({
      year: 2026,
      month: 1,
      day: 5,
      hour: 3,
      minute: 0,
    })
  })
})

describe('describeRrule 按任务时区显示', () => {
  it('上海任务的每周一 03:00', () => {
    const dtstart = wall('Asia/Shanghai', 2026, 1, 5, 3, 0)
    expect(describeRrule('FREQ=WEEKLY;BYDAY=MO', dtstart, 'short', 'Asia/Shanghai')).toBe(
      '每周一 03:00',
    )
  })

  it('UTC 任务的 09:00 不被设备时区改写', () => {
    const dtstart = Date.UTC(2026, 11, 4, 9, 0)
    expect(describeRrule('FREQ=DAILY', dtstart, 'short', 'UTC')).toBe('每天 09:00')
  })

  it('YEARLY 仍能忠实描述', () => {
    expect(describeRrule('FREQ=YEARLY', Date.UTC(2026, 11, 4, 3, 0), 'short', 'UTC')).toBe(
      '每年 03:00',
    )
  })

  it('带 BYHOUR 的规则不拿 dtstart 的时间冒充', () => {
    expect(
      describeRrule(
        'FREQ=DAILY;BYHOUR=9;BYMINUTE=0',
        Date.UTC(2026, 11, 3, 19, 57),
        'short',
        'UTC',
      ),
    ).toBe('自定义规则')
  })

  it('带序号 BYDAY 的规则描述不了', () => {
    expect(
      describeRrule('FREQ=WEEKLY;BYDAY=1MO', Date.UTC(2026, 11, 7, 3, 0), 'short', 'UTC'),
    ).toBe('自定义规则')
  })
})

describe('timeZoneSuffix', () => {
  it('同时区不标注，跨时区标注', () => {
    expect(timeZoneSuffix(deviceTimeZone())).toBe('')
    const other = deviceTimeZone() === 'UTC' ? 'Asia/Shanghai' : 'UTC'
    expect(timeZoneSuffix(other)).toBe(` · ${other}`)
  })
})

describe('draftToRrule 按任务时区生成 dtstart', () => {
  it('上海任务每天 09:00 → 01:00Z', () => {
    const now = new Date(Date.UTC(2026, 0, 5, 0, 0))
    const built = draftToRrule(
      { kind: 'daily', interval: 1, time: { hour: 9, minute: 0 }, end: { kind: 'never' } },
      'Asia/Shanghai',
      now,
    )
    expect(built.dtstart).toBe(Date.UTC(2026, 0, 5, 1, 0))
    expect(built.recurrenceRule).toBe('FREQ=DAILY')
  })

  it('结束日期按任务时区当天 23:59:59 写入 UNTIL', () => {
    const now = new Date(Date.UTC(2026, 0, 5, 0, 0))
    const endDate = new Date(2026, 11, 31, 12, 0, 0)
    const built = draftToRrule(
      {
        kind: 'daily',
        interval: 1,
        time: { hour: 9, minute: 0 },
        end: { kind: 'until', date: endDate.getTime() },
      },
      'Asia/Shanghai',
      now,
    )
    expect(built.recurrenceRule).toContain('UNTIL=20261231T155959Z')
  })
})
