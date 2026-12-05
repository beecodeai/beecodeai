/**
 * timezone.ts — 浏览器侧的 IANA 时区换算（Intl，不引第三方依赖）
 *
 * 与 server/src/timezone.ts 同一套规则（RFC 5545 §3.3.5 + Errata 4271）：
 * 春季跳变的缺口按跳变前的 offset 解释，秋季回拨的重复时刻取第一次。
 * 两个模块不互相 import（模块边界），一起用同一组测试向量约束。
 */

export interface WallParts {
  year: number
  month: number
  day: number
  hour: number
  minute: number
  second: number
}

const DAY_MS = 86_400_000

const formatters = new Map<string, Intl.DateTimeFormat>()

function formatterFor(timeZone: string): Intl.DateTimeFormat {
  let formatter = formatters.get(timeZone)
  if (!formatter) {
    formatter = new Intl.DateTimeFormat('en-US', {
      timeZone,
      hourCycle: 'h23',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
    })
    formatters.set(timeZone, formatter)
  }
  return formatter
}

/** 当前设备的 IANA 时区。 */
export function deviceTimeZone(): string {
  return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC'
}

/** 原始设备时区；浏览器给不出时返回 null。需要区分「真的取不到」的路径用它，不要用带 UTC 兜底的 deviceTimeZone。 */
export function detectedDeviceTimeZone(): string | null {
  const timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone
  return timeZone && timeZone.length > 0 ? timeZone : null
}

/** 当前设备时区；取不到时抛错。创建 / 改时区等必须知道用户时区的路径用它，不静默落 UTC。 */
export function requireDeviceTimeZone(): string {
  const timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone
  if (!timeZone) throw new Error('无法确定设备时区，请检查系统时区设置')
  return timeZone
}

/** IANA 时区的中文显示名；取不到时退回 IANA。 */
export function timeZoneDisplayName(timeZone: string): string {
  try {
    const parts = new Intl.DateTimeFormat('zh-CN', {
      timeZone,
      timeZoneName: 'long',
    }).formatToParts(new Date())
    const name = parts.find((part) => part.type === 'timeZoneName')?.value
    return name && name !== timeZone ? name : timeZone
  } catch {
    return timeZone
  }
}

/** UTC 时刻 → 该时区的墙上时间。 */
export function wallPartsInZone(timeZone: string, epoch: number): WallParts {
  const parts = formatterFor(timeZone).formatToParts(new Date(epoch))
  const value = (type: string): number => {
    const part = parts.find((item) => item.type === type)
    return part ? Number(part.value) : Number.NaN
  }
  return {
    year: value('year'),
    month: value('month'),
    day: value('day'),
    hour: value('hour'),
    minute: value('minute'),
    second: value('second'),
  }
}

function offsetMsAt(timeZone: string, epoch: number): number {
  const second = Math.floor(epoch / 1000) * 1000
  const wall = wallPartsInZone(timeZone, second)
  return Date.UTC(wall.year, wall.month - 1, wall.day, wall.hour, wall.minute, wall.second) - second
}

function sameWall(a: WallParts, b: WallParts): boolean {
  return (
    a.year === b.year &&
    a.month === b.month &&
    a.day === b.day &&
    a.hour === b.hour &&
    a.minute === b.minute &&
    a.second === b.second
  )
}

/** 该时区的墙上时间 → UTC 时刻；缺口按跳变前 offset，重复时刻取第一次。 */
export function zonedWallToEpoch(timeZone: string, wall: WallParts): number {
  const wallUtc = Date.UTC(wall.year, wall.month - 1, wall.day, wall.hour, wall.minute, wall.second)
  const before = offsetMsAt(timeZone, wallUtc - DAY_MS)
  const after = offsetMsAt(timeZone, wallUtc + DAY_MS)
  const candidates = before === after ? [wallUtc - before] : [wallUtc - before, wallUtc - after]
  const matches = candidates.filter((epoch) => sameWall(wallPartsInZone(timeZone, epoch), wall))
  if (matches.length > 0) return Math.min(...matches)
  return wallUtc - before
}

/** 该时区下的「YYYY-MM-DD HH:mm:ss」。 */
export function formatDateTimeInZone(epoch: number, timeZone: string): string {
  const wall = wallPartsInZone(timeZone, epoch)
  const pad = (value: number) => String(value).padStart(2, '0')
  return `${wall.year}-${pad(wall.month)}-${pad(wall.day)} ${pad(wall.hour)}:${pad(wall.minute)}:${pad(wall.second)}`
}

/** 该时区下某一天的正午（用设备本地 Date 表示同一日历日，避免日期选择器跳日）。 */
export function zonedDateNoonInDevice(epoch: number, timeZone: string): Date {
  const wall = wallPartsInZone(timeZone, epoch)
  return new Date(wall.year, wall.month - 1, wall.day, 12, 0, 0, 0)
}

/** 设备本地日期（年月日）→ 该时区当天 23:59:59 的 UTC 时刻。 */
export function endOfDayInZone(date: Date, timeZone: string): number {
  return zonedWallToEpoch(timeZone, {
    year: date.getFullYear(),
    month: date.getMonth() + 1,
    day: date.getDate(),
    hour: 23,
    minute: 59,
    second: 59,
  })
}
