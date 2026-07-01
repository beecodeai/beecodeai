/**
 * rrule-utils.ts — 重复任务 RRULE 工具库（纯函数）
 *
 * 提供预设规则构造、人类可读描述、时区转换。
 * RRULE 与 DTSTART 完全分离，前端负责时区转换，后端只处理 UTC。
 */

import { RRule, type Weekday as RRuleWeekday } from 'rrule'

// ─── Types ───────────────────────────────────────────────────────────

export type Weekday = 'MO' | 'TU' | 'WE' | 'TH' | 'FR' | 'SA' | 'SU'

export type LocalTime = { hour: number; minute: number }

export type RecurrencePreset =
  | { kind: 'manual' }
  | { kind: 'daily'; time: LocalTime }
  | { kind: 'weekdays'; time: LocalTime }
  | { kind: 'weekly'; weekdays: Weekday[]; time: LocalTime }
  | { kind: 'monthly'; dayOfMonth: number; time: LocalTime }

// ─── Weekday mapping ─────────────────────────────────────────────────

const WEEKDAY_MAP: Record<string, RRuleWeekday> = {
  MO: RRule.MO,
  TU: RRule.TU,
  WE: RRule.WE,
  TH: RRule.TH,
  FR: RRule.FR,
  SA: RRule.SA,
  SU: RRule.SU,
}

// ─── Core functions ──────────────────────────────────────────────────

/**
 * 预设 → { recurrenceRule, dtstart }，用户本地时间 → UTC
 *
 * - 手动触发返回 { null, null }
 * - 定时触发时，dtstart 取今天该时间（已过则取明天），转 UTC epoch ms
 */
export function buildRrule(
  preset: RecurrencePreset,
  now: Date = new Date(),
): { recurrenceRule: string | null; dtstart: number | null } {
  if (preset.kind === 'manual') {
    return { recurrenceRule: null, dtstart: null }
  }

  const dtstart = computeNextDtstart(preset.time, now)
  const rule = buildRRuleObject(preset, new Date(dtstart))

  return {
    recurrenceRule: extractRuleString(rule),
    dtstart,
  }
}

/**
 * RRULE + dtstart → 人类可读描述（用于 UI 显示）
 *
 * dtstart 是 UTC epoch ms，描述中显示用户本地时间。
 *
 * @param variant - 显示模式：
 *   - 'short'（默认）：卡片用，只显示频率+时间，简短
 *   - 'full'：详情用，显示频率+时间+结束条件，完整
 */
export function describeRrule(
  recurrenceRule: string | null,
  dtstart: number | null,
  variant: 'short' | 'full' = 'short',
): string {
  if (recurrenceRule === null || dtstart === null) {
    return '手动触发'
  }

  const time = dtstartToLocalTime(dtstart)
  const timeStr = formatTime(time)

  try {
    const rule = parseRRule(recurrenceRule, dtstart)
    return formatRuleDescription(rule, timeStr, variant)
  } catch {
    return '自定义规则'
  }
}

/** 规则类型 — 用于 UI 图标和配色区分 */
export type RecurrenceKind =
  | 'manual'
  | 'minutely'
  | 'hourly'
  | 'daily'
  | 'weekdays'
  | 'weekly'
  | 'monthly'
  | 'yearly'
  | 'custom'

/**
 * RRULE + dtstart → 规则类型（用于 UI 图标和配色）
 *
 * - manual: 无 recurrenceRule
 * - minutely: FREQ=MINUTELY
 * - hourly: FREQ=HOURLY
 * - daily: FREQ=DAILY
 * - weekdays: FREQ=WEEKLY, byweekday = MO-FR
 * - weekly: FREQ=WEEKLY, 其他情况
 * - monthly: FREQ=MONTHLY
 * - yearly: FREQ=YEARLY
 * - custom: 解析失败或其他未知频率
 */
export function classifyRrule(
  recurrenceRule: string | null,
  dtstart: number | null,
): RecurrenceKind {
  if (recurrenceRule === null || dtstart === null) {
    return 'manual'
  }

  try {
    const rule = parseRRule(recurrenceRule, dtstart)
    const options = rule.origOptions

    if (options.freq === RRule.MINUTELY) {
      return 'minutely'
    }

    if (options.freq === RRule.HOURLY) {
      return 'hourly'
    }

    if (options.freq === RRule.DAILY) {
      return 'daily'
    }

    if (options.freq === RRule.WEEKLY) {
      const weekdays = options.byweekday as unknown[] | undefined
      const weekdaySet = new Set(
        (weekdays ?? []).map((w) => (w as { weekday?: number }).weekday ?? -1),
      )
      const isWeekdays = weekdaySet.size === 5 && [0, 1, 2, 3, 4].every((i) => weekdaySet.has(i))
      return isWeekdays ? 'weekdays' : 'weekly'
    }

    if (options.freq === RRule.MONTHLY) {
      return 'monthly'
    }

    if (options.freq === RRule.YEARLY) {
      return 'yearly'
    }

    return 'custom'
  } catch {
    return 'custom'
  }
}

/**
 * 本地时间 → UTC epoch ms（基于用户当前时区）
 */
export function localToDtstart(date: Date, time: LocalTime): number {
  const local = new Date(date)
  local.setHours(time.hour, time.minute, 0, 0)
  return local.getTime()
}

/**
 * UTC epoch ms → 本地时间显示（hour:minute）
 */
export function dtstartToLocalTime(dtstart: number): LocalTime {
  const d = new Date(dtstart)
  return { hour: d.getHours(), minute: d.getMinutes() }
}

// ─── Internal helpers ────────────────────────────────────────────────

/**
 * 计算下一个 dtstart：今天该时间（已过则取明天），转 UTC epoch ms
 */
function computeNextDtstart(time: LocalTime, now: Date): number {
  const today = new Date(now)
  today.setHours(time.hour, time.minute, 0, 0)

  if (today.getTime() <= now.getTime()) {
    today.setDate(today.getDate() + 1)
  }

  return today.getTime()
}

/**
 * 根据预设类型构建 RRule 对象
 */
function buildRRuleObject(preset: RecurrencePreset, dtstart: Date): RRule {
  switch (preset.kind) {
    case 'daily':
      return new RRule({ freq: RRule.DAILY, dtstart })
    case 'weekdays':
      return new RRule({
        freq: RRule.WEEKLY,
        byweekday: [RRule.MO, RRule.TU, RRule.WE, RRule.TH, RRule.FR],
        dtstart,
      })
    case 'weekly':
      return new RRule({
        freq: RRule.WEEKLY,
        byweekday: preset.weekdays.map((d) => WEEKDAY_MAP[d]),
        dtstart,
      })
    case 'monthly':
      return new RRule({
        freq: RRule.MONTHLY,
        bymonthday: preset.dayOfMonth,
        dtstart,
      })
    default:
      return new RRule({ freq: RRule.DAILY, dtstart })
  }
}

/**
 * 从 RRule 对象提取纯 RRULE 字符串（不含 DTSTART 行）
 */
function extractRuleString(rule: RRule): string {
  const str = rule.toString()
  return str
    .split('\n')
    .filter((line) => line.startsWith('RRULE:'))
    .map((line) => line.replace('RRULE:', ''))
    .join('')
}

/**
 * 解析 RRULE 字符串为 RRule 对象（附带 dtstart 用于解析）
 */
function parseRRule(recurrenceRule: string, dtstart: number): RRule {
  const dtstartStr = new Date(dtstart)
    .toISOString()
    .replace(/[-:]/g, '')
    .replace(/\.\d{3}/, '')
  const rruleStr = `DTSTART:${dtstartStr}\nRRULE:${recurrenceRule}`
  return RRule.fromString(rruleStr)
}

/**
 * 格式化时间为中文字符串
 */
function formatTime(time: LocalTime): string {
  const h = String(time.hour).padStart(2, '0')
  const m = String(time.minute).padStart(2, '0')
  return `${h}:${m}`
}

/**
 * RRule weekday 对象 → 中文名
 */
function weekdayToCN(w: unknown): string {
  // RRule Weekday 对象有 .weekday 属性（0=MO, 1=TU, ..., 6=SU）
  const idx = (w as { weekday?: number }).weekday ?? -1
  const names = ['周一', '周二', '周三', '周四', '周五', '周六', '周日']
  return names[idx] ?? `周${idx}`
}

/**
 * 将 RRule 对象格式化为中文描述
 *
 * @param variant - 'short'（卡片用，只显示频率+时间）或 'full'（详情用，显示结束条件）
 */
function formatRuleDescription(rule: RRule, timeStr: string, variant: 'short' | 'full'): string {
  const options = rule.origOptions
  const interval = typeof options.interval === 'number' ? options.interval : 1

  // 频率描述
  let freqDesc = ''

  if (options.freq === RRule.MINUTELY) {
    freqDesc = interval > 1 ? `每 ${interval} 分钟` : '每分钟'
  } else if (options.freq === RRule.HOURLY) {
    freqDesc = interval > 1 ? `每 ${interval} 小时` : '每小时'
  } else if (options.freq === RRule.DAILY) {
    const dayPart = interval > 1 ? ` ${interval} 天` : '天'
    freqDesc = `每${dayPart} ${timeStr}`
  } else if (options.freq === RRule.WEEKLY && options.byweekday) {
    const weekdays = (options.byweekday as unknown[]).map((w) => weekdayToCN(w)).join('、')
    if (interval > 1) {
      freqDesc = `每 ${interval} 周的${weekdays} ${timeStr}`
    } else {
      freqDesc = `每${weekdays} ${timeStr}`
    }
  } else if (options.freq === RRule.MONTHLY && options.bymonthday) {
    const days = Array.isArray(options.bymonthday) ? options.bymonthday : [options.bymonthday]
    const daysStr = days.join('、')
    if (interval > 1) {
      freqDesc = `每 ${interval} 个月的 ${daysStr} 号 ${timeStr}`
    } else {
      freqDesc = `每月 ${daysStr} 号 ${timeStr}`
    }
  } else if (options.freq === RRule.YEARLY) {
    freqDesc = interval > 1 ? `每 ${interval} 年 ${timeStr}` : `每年 ${timeStr}`
  } else {
    return '自定义规则'
  }

  // short 模式只返回频率描述
  if (variant === 'short') {
    return freqDesc
  }

  // full 模式追加结束条件
  const endDesc = buildEndDescription(options)
  return endDesc ? `${freqDesc}，${endDesc}` : freqDesc
}

/**
 * 构建结束条件描述（用于 full 模式）
 */
function buildEndDescription(options: { count?: number | null; until?: Date | null }): string {
  if (typeof options.count === 'number') {
    return `重复 ${options.count} 次后结束`
  }
  if (options.until instanceof Date) {
    const d = options.until
    const y = d.getFullYear()
    const m = String(d.getMonth() + 1).padStart(2, '0')
    const dd = String(d.getDate()).padStart(2, '0')
    return `${y}-${m}-${dd} 后结束`
  }
  return ''
}
