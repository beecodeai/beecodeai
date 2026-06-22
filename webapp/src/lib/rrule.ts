/**
 * RRULE 工具函数
 *
 * 解析和描述重复规则
 */

/**
 * 描述重复规则为人类可读的文本
 *
 * @param recurrenceRule - RRULE 字符串（如 "FREQ=DAILY;BYHOUR=9;BYMINUTE=0"）
 * @param dtstart - 开始时间（UTC epoch ms）
 * @returns 描述文本
 */
export function describeRrule(recurrenceRule: string | null, dtstart: number | null): string {
  // 手动触发
  if (!recurrenceRule) {
    return '手动触发'
  }

  // 解析时间
  const timeStr = dtstart ? formatTime(dtstart) : ''

  // 解析规则
  const rule = parseRrule(recurrenceRule)

  if (rule.freq === 'DAILY') {
    return timeStr ? `每天 ${timeStr}` : '每天'
  }

  if (rule.freq === 'WEEKLY') {
    if (rule.byday && rule.byday.length > 0) {
      const days = rule.byday.map(dayName).join('、')
      return timeStr ? `每周${days} ${timeStr}` : `每周${days}`
    }
    return timeStr ? `每周 ${timeStr}` : '每周'
  }

  if (rule.freq === 'MONTHLY') {
    if (rule.bymonthday) {
      return timeStr ? `每月 ${rule.bymonthday} 号 ${timeStr}` : `每月 ${rule.bymonthday} 号`
    }
    return timeStr ? `每月 ${timeStr}` : '每月'
  }

  if (rule.freq === 'YEARLY') {
    return timeStr ? `每年 ${timeStr}` : '每年'
  }

  // 兜底
  return recurrenceRule
}

/**
 * 解析 RRULE 字符串为结构化对象
 */
function parseRrule(rrule: string): {
  freq: string
  byday?: string[]
  bymonthday?: number
  byhour?: number
  byminute?: number
} {
  const parts = rrule.split(';')
  const result: Record<string, string> = {}

  for (const part of parts) {
    const [key, value] = part.split('=')
    if (key && value) {
      result[key] = value
    }
  }

  return {
    freq: result.FREQ ?? '',
    byday: result.BYDAY ? result.BYDAY.split(',') : undefined,
    bymonthday: result.BYMONTHDAY ? parseInt(result.BYMONTHDAY, 10) : undefined,
    byhour: result.BYHOUR ? parseInt(result.BYHOUR, 10) : undefined,
    byminute: result.BYMINUTE ? parseInt(result.BYMINUTE, 10) : undefined,
  }
}

/**
 * 格式化时间（UTC epoch ms → 本地时间 HH:mm）
 */
function formatTime(epochMs: number): string {
  const date = new Date(epochMs)
  const hours = date.getHours().toString().padStart(2, '0')
  const minutes = date.getMinutes().toString().padStart(2, '0')
  return `${hours}:${minutes}`
}

/**
 * 星期几的中文名称
 */
function dayName(day: string): string {
  const map: Record<string, string> = {
    MO: '一',
    TU: '二',
    WE: '三',
    TH: '四',
    FR: '五',
    SA: '六',
    SU: '日',
  }
  return map[day] ?? day
}
