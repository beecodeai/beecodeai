/**
 * 用量统计共用的日期工具：按 IANA 时区分桶与窗口边界。
 *
 * 说明：`formatDateInTimezone` / `subtractCalendarDays` 原来内联在 `usage-report.ts`，
 * DSH collector 也要用同一口径，因此抽到这里，避免同一判据两份实现漂移。
 */

export function formatDateInTimezone(date: Date, timezone: string): string {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: timezone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(date)
  const values = Object.fromEntries(parts.map((part) => [part.type, part.value]))
  return `${values.year}-${values.month}-${values.day}`
}

export function subtractCalendarDays(date: string, days: number): string {
  const [year, month, day] = date.split('-').map(Number)
  const value = new Date(Date.UTC(year!, month! - 1, day! - days))
  return value.toISOString().slice(0, 10)
}

/** 某个本地日 00:00 在该时区对应的 UTC 毫秒时间戳（用于按 mtime 裁剪会话文件）。 */
export function startOfDayEpochMs(date: string, timezone: string): number {
  const [year, month, day] = date.split('-').map(Number)
  const utcMidnight = Date.UTC(year!, month! - 1, day!)
  const offset = timezoneOffsetMs(utcMidnight, timezone)
  const candidate = utcMidnight - offset
  // 夏令时切换当天，午夜与 UTC 午夜的偏移可能不同，用候选时刻再校正一次。
  const correctedOffset = timezoneOffsetMs(candidate, timezone)
  return correctedOffset === offset ? candidate : utcMidnight - correctedOffset
}

function timezoneOffsetMs(epochMs: number, timezone: string): number {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: timezone,
    hourCycle: 'h23',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  }).formatToParts(new Date(epochMs))
  const values = Object.fromEntries(parts.map((part) => [part.type, part.value]))
  const asUtc = Date.UTC(
    Number(values.year),
    Number(values.month) - 1,
    Number(values.day),
    Number(values.hour),
    Number(values.minute),
    Number(values.second),
  )
  return asUtc - epochMs
}
