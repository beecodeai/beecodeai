/**
 * timezone.ts — IANA 时区与 UTC 的换算（只用 Intl，不引第三方依赖）
 *
 * 重复规则里的「周几 / 几号 / 几点」是任务时区的墙上时间；dtstart / nextRunAt 是 UTC 时刻。
 * 这里负责两者之间的边界换算，DST 按 RFC 5545 §3.3.5 + Errata 4271：
 * - 不存在的墙上时间（春季跳 1 小时）：按跳变前的 offset 解释；
 * - 重复的墙上时间（秋季回拨）：取第一次（较早的时刻）；
 * - 非法日期由调用方跳过。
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

/** IANA 时区名称是否被运行时认识。 */
export function isTimeZone(timeZone: string): boolean {
  try {
    formatterFor(timeZone)
    return true
  } catch {
    return false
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

/** 该时刻在时区里的 offset（墙上时间 - UTC，毫秒）。 */
function offsetMsAt(timeZone: string, epoch: number): number {
  // 格式化精度到秒，先把毫秒截掉，避免 Date.UTC 与 epoch 的毫秒差污染 offset。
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

/**
 * 该时区的墙上时间 → UTC 时刻。
 *
 * 普通时刻唯一；秋季回拨的重复时刻取第一次（较早）；春季跳变的缺口按跳变前的 offset
 * 解释（例如纽约 02:30 不存在 → 03:30 EDT）。
 */
export function zonedWallToEpoch(timeZone: string, wall: WallParts): number {
  const wallUtc = Date.UTC(wall.year, wall.month - 1, wall.day, wall.hour, wall.minute, wall.second)
  const before = offsetMsAt(timeZone, wallUtc - DAY_MS)
  const after = offsetMsAt(timeZone, wallUtc + DAY_MS)
  const candidates = before === after ? [wallUtc - before] : [wallUtc - before, wallUtc - after]
  const matches = candidates.filter((epoch) => sameWall(wallPartsInZone(timeZone, epoch), wall))
  if (matches.length > 0) return Math.min(...matches)
  // 缺口：按跳变前的 offset 解释，落点顺延到跳变之后。
  return wallUtc - before
}
