import { describe, expect, it, vi } from 'vitest'
import { draftToRrule } from '@/lib/rrule-draft'
import { describeRrule, timeZoneSuffix } from '@/lib/rrule-utils'
import {
  detectedDeviceTimeZone,
  deviceTimeZone,
  requireDeviceTimeZone,
  timeZoneDisplayName,
  wallPartsInZone,
  zonedWallToEpoch,
} from '@/lib/timezone'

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
  it('同时区不标注，跨时区标注中文名', () => {
    expect(timeZoneSuffix(deviceTimeZone())).toBe('')
    const other = deviceTimeZone() === 'UTC' ? 'Asia/Shanghai' : 'UTC'
    expect(timeZoneSuffix(other)).toBe(` · ${timeZoneDisplayName(other)}`)
  })
})

describe('timeZoneDisplayName', () => {
  it('用中文显示 IANA 时区', () => {
    expect(timeZoneDisplayName('Asia/Shanghai')).toBe('中国标准时间')
    expect(timeZoneDisplayName('UTC')).toBe('协调世界时')
  })

  it('无效时区退回 IANA 原名，不抛错', () => {
    expect(timeZoneDisplayName('Mars/Base')).toBe('Mars/Base')
  })
})

describe('detectedDeviceTimeZone', () => {
  it('浏览器给不出时区时返回 null，不落 UTC', () => {
    const spy = vi
      .spyOn(Intl.DateTimeFormat.prototype, 'resolvedOptions')
      .mockReturnValue({ timeZone: '' } as Intl.ResolvedDateTimeFormatOptions)
    try {
      expect(detectedDeviceTimeZone()).toBeNull()
    } finally {
      spy.mockRestore()
    }
  })

  it('正常返回设备时区', () => {
    expect(detectedDeviceTimeZone()).toBe(Intl.DateTimeFormat().resolvedOptions().timeZone)
  })
})

describe('requireDeviceTimeZone', () => {
  it('取不到设备时区时抛错，不落 UTC', () => {
    const spy = vi
      .spyOn(Intl.DateTimeFormat.prototype, 'resolvedOptions')
      .mockReturnValue({ timeZone: '' } as Intl.ResolvedDateTimeFormatOptions)
    try {
      expect(() => requireDeviceTimeZone()).toThrow('无法确定设备时区')
    } finally {
      spy.mockRestore()
    }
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
