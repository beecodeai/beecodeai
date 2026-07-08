/**
 * rrule-draft.ts — RRuleDraft 数据层
 *
 * RRuleDraft 是 RRuleBuilder 组件的可视化交互模型，比 RecurrencePreset 更丰富：
 * - 支持分钟/小时/天/周/月 5 种频率 + 间隔
 * - 支持 COUNT / UNTIL 两种结束条件（永不 / N 次 / 指定日期）
 * - 每月几号支持负数（-1 = 最后一天，-2 = 倒数第二天）
 *
 * 与协议层（recurrenceRule 字符串 + dtstart UTC epoch ms）的双向转换：
 * - draftToRrule: RRuleDraft → { recurrenceRule, dtstart }
 * - rruleToDraft: { recurrenceRule, dtstart } → RRuleDraft（编辑回填用）
 */

import { RRule, type Options as RRuleOptions, type Weekday as RRuleWeekday } from 'rrule'
import type { LocalTime, Weekday } from './rrule-utils'

// ─── Types ───────────────────────────────────────────────────────────

export type { LocalTime, Weekday }

export type FreqKind = 'minutely' | 'hourly' | 'daily' | 'weekly' | 'monthly'

export type RecurrenceEnd =
  | { kind: 'never' }
  | { kind: 'count'; count: number }
  | { kind: 'until'; date: number } // UTC epoch ms

export type RRuleDraft =
  | { kind: 'manual' }
  | { kind: 'minutely'; interval: number; end: RecurrenceEnd }
  | { kind: 'hourly'; interval: number; end: RecurrenceEnd }
  | { kind: 'daily'; interval: number; time: LocalTime; end: RecurrenceEnd }
  | { kind: 'weekly'; interval: number; weekdays: Weekday[]; time: LocalTime; end: RecurrenceEnd }
  | {
      kind: 'monthly'
      interval: number
      /** 每月几号，支持负数（-1 = 最后一天，-2 = 倒数第二天） */
      daysOfMonth: number[]
      time: LocalTime
      end: RecurrenceEnd
    }

// ─── Constants ───────────────────────────────────────────────────────

export const WEEKDAYS: Weekday[] = ['MO', 'TU', 'WE', 'TH', 'FR', 'SA', 'SU']

export const WEEKDAY_LABELS: Record<Weekday, string> = {
  MO: '一',
  TU: '二',
  WE: '三',
  TH: '四',
  FR: '五',
  SA: '六',
  SU: '日',
}

export const FREQ_CONFIG: Record<
  FreqKind,
  {
    label: string
    intervalMax: number
    intervalUnit: (n: number) => string
  }
> = {
  minutely: {
    label: '分钟',
    intervalMax: 60,
    intervalUnit: () => '分钟',
  },
  hourly: {
    label: '小时',
    intervalMax: 24,
    intervalUnit: () => '小时',
  },
  daily: {
    label: '每天',
    intervalMax: 31,
    intervalUnit: () => '天',
  },
  weekly: {
    label: '每周',
    intervalMax: 12,
    intervalUnit: () => '周',
  },
  monthly: {
    label: '每月',
    intervalMax: 12,
    intervalUnit: () => '月',
  },
}

// ─── Weekday mapping ─────────────────────────────────────────────────

const WEEKDAY_MAP: Record<Weekday, RRuleWeekday> = {
  MO: RRule.MO,
  TU: RRule.TU,
  WE: RRule.WE,
  TH: RRule.TH,
  FR: RRule.FR,
  SA: RRule.SA,
  SU: RRule.SU,
}

const RRULE_WEEKDAY_TO_KEY: Record<number, Weekday> = {
  0: 'MO',
  1: 'TU',
  2: 'WE',
  3: 'TH',
  4: 'FR',
  5: 'SA',
  6: 'SU',
}

// ─── Default & switch ────────────────────────────────────────────────

/** 默认 draft：每小时一次、永不结束（最常用场景） */
export function createDefaultDraft(): RRuleDraft {
  return {
    kind: 'hourly',
    interval: 1,
    end: { kind: 'never' },
  }
}

/**
 * 频率切换：保留 interval/end，按需补全 time/weekdays/daysOfMonth
 *
 * 从 minutely/hourly 切到 daily/weekly/monthly 时补 time=09:00；
 * 切到 weekly 时用「今天星期」补 weekdays；
 * 切到 monthly 时用「今天日期」补 daysOfMonth。
 */
export function switchFreq(
  draft: RRuleDraft,
  targetFreq: FreqKind,
  now: Date = new Date(),
): RRuleDraft {
  const interval = draft.kind === 'manual' ? 1 : draft.interval
  const end = draft.kind === 'manual' ? ({ kind: 'never' } as const) : draft.end
  const currentTime: LocalTime =
    draft.kind === 'daily' || draft.kind === 'weekly' || draft.kind === 'monthly'
      ? draft.time
      : { hour: 9, minute: 0 }

  switch (targetFreq) {
    case 'minutely':
      return { kind: 'minutely', interval, end }
    case 'hourly':
      return { kind: 'hourly', interval, end }
    case 'daily':
      return { kind: 'daily', interval, time: currentTime, end }
    case 'weekly': {
      const weekday = getWeekdayFromDate(now)
      const existingWeekdays = draft.kind === 'weekly' ? draft.weekdays : []
      const weekdays = existingWeekdays.length > 0 ? existingWeekdays : [weekday]
      return { kind: 'weekly', interval, weekdays, time: currentTime, end }
    }
    case 'monthly': {
      const dayOfMonth = now.getDate()
      const existingDays = draft.kind === 'monthly' ? draft.daysOfMonth : []
      const daysOfMonth = existingDays.length > 0 ? existingDays : [dayOfMonth]
      return { kind: 'monthly', interval, daysOfMonth, time: currentTime, end }
    }
  }
}

// ─── Draft → RRULE ───────────────────────────────────────────────────

/**
 * RRuleDraft → { recurrenceRule, dtstart }：用户本地时间 → UTC
 *
 * - 手动触发返回 { null, null }
 * - minutely/hourly：dtstart 取当前时刻（立即开始）
 * - daily/weekly/monthly：dtstart 取今天该本地时间（已过则取明天）
 * - 结束条件：COUNT 数字 或 UNTIL UTC ISO8601（YYYYMMDDTHHMMSSZ）
 */
export function draftToRrule(
  draft: RRuleDraft,
  now: Date = new Date(),
): { recurrenceRule: string | null; dtstart: number | null } {
  if (draft.kind === 'manual') {
    return { recurrenceRule: null, dtstart: null }
  }

  const dtstart = computeDtstart(draft, now)
  const rule = buildRRuleObject(draft, new Date(dtstart))

  return {
    recurrenceRule: extractRuleString(rule),
    dtstart,
  }
}

function computeDtstart(draft: Exclude<RRuleDraft, { kind: 'manual' }>, now: Date): number {
  if (draft.kind === 'minutely' || draft.kind === 'hourly') {
    return now.getTime()
  }
  return computeNextLocalDtstart(draft.time, now)
}

function computeNextLocalDtstart(time: LocalTime, now: Date): number {
  const today = new Date(now)
  today.setHours(time.hour, time.minute, 0, 0)
  if (today.getTime() <= now.getTime()) {
    today.setDate(today.getDate() + 1)
  }
  return today.getTime()
}

function buildRRuleObject(draft: Exclude<RRuleDraft, { kind: 'manual' }>, dtstart: Date): RRule {
  const baseOptions: Partial<RRuleOptions> = { dtstart }
  const endOpts = buildEndOptions(draft.end)
  const opts: Partial<RRuleOptions> = { ...baseOptions, ...endOpts }

  switch (draft.kind) {
    case 'minutely':
      return new RRule({ ...opts, freq: RRule.MINUTELY, interval: draft.interval })
    case 'hourly':
      return new RRule({ ...opts, freq: RRule.HOURLY, interval: draft.interval })
    case 'daily':
      return new RRule({ ...opts, freq: RRule.DAILY, interval: draft.interval })
    case 'weekly':
      return new RRule({
        ...opts,
        freq: RRule.WEEKLY,
        interval: draft.interval,
        byweekday: draft.weekdays.map((d) => WEEKDAY_MAP[d]),
      })
    case 'monthly':
      return new RRule({
        ...opts,
        freq: RRule.MONTHLY,
        interval: draft.interval,
        bymonthday: draft.daysOfMonth,
      })
  }
}

function buildEndOptions(end: RecurrenceEnd): Partial<Pick<RRuleOptions, 'count' | 'until'>> {
  if (end.kind === 'count') return { count: end.count }
  if (end.kind === 'until') return { until: new Date(end.date) }
  return {}
}

/** RRULE 字段约定顺序（FREQ 永远在最前） */
const RRULE_FIELD_ORDER = ['FREQ', 'INTERVAL', 'COUNT', 'UNTIL', 'BYDAY', 'BYMONTHDAY']

function extractRuleString(rule: RRule): string {
  const str = rule.toString()
  const ruleLine = str
    .split('\n')
    .filter((line) => line.startsWith('RRULE:'))
    .map((line) => line.replace('RRULE:', ''))
    .join('')
  // 解析键值对、剥离默认 INTERVAL=1、按约定顺序重排
  const pairs = ruleLine.split(';').filter((p) => p.includes('='))
  const map = new Map<string, string>()
  for (const p of pairs) {
    const [k, v] = p.split('=')
    if (k === 'INTERVAL' && v === '1') continue // 默认值不写出
    map.set(k, v)
  }
  return RRULE_FIELD_ORDER.filter((k) => map.has(k))
    .map((k) => `${k}=${map.get(k)}`)
    .join(';')
}

// ─── RRULE → Draft（反向解析，编辑回填） ─────────────────────────

/**
 * { recurrenceRule, dtstart } → RRuleDraft
 *
 * null → manual；
 * 否则解析 RRULE 字符串，按 freq 还原 draft 字段，未识别字段会被丢弃。
 */
export function rruleToDraft(
  recurrenceRule: string | null,
  dtstart: number | null,
  now: Date = new Date(),
): RRuleDraft {
  if (recurrenceRule === null || dtstart === null) {
    return { kind: 'manual' }
  }

  try {
    const rule = parseRRule(recurrenceRule, dtstart)
    const opts = rule.origOptions
    return optionsToDraft(opts, dtstart, now)
  } catch {
    // 解析失败回退到默认 hourly
    return createDefaultDraft()
  }
}

function optionsToDraft(opts: Partial<RRuleOptions>, dtstart: number, now: Date): RRuleDraft {
  const interval = typeof opts.interval === 'number' ? opts.interval : 1
  const end = optionsToEnd(opts)
  const time = dtstartToLocalTime(dtstart)

  switch (opts.freq) {
    case RRule.MINUTELY:
      return { kind: 'minutely', interval, end }
    case RRule.HOURLY:
      return { kind: 'hourly', interval, end }
    case RRule.DAILY:
      return { kind: 'daily', interval, time, end }
    case RRule.WEEKLY: {
      const weekdays = extractWeekdays(opts.byweekday ?? null)
      const fallback = [getWeekdayFromDate(now)]
      return {
        kind: 'weekly',
        interval,
        weekdays: weekdays.length > 0 ? weekdays : fallback,
        time,
        end,
      }
    }
    case RRule.MONTHLY: {
      const daysOfMonth = extractDaysOfMonth(opts.bymonthday ?? null)
      const fallback = [now.getDate()]
      return {
        kind: 'monthly',
        interval,
        daysOfMonth: daysOfMonth.length > 0 ? daysOfMonth : fallback,
        time,
        end,
      }
    }
    default:
      return createDefaultDraft()
  }
}

function optionsToEnd(opts: Partial<RRuleOptions>): RecurrenceEnd {
  if (typeof opts.count === 'number') {
    return { kind: 'count', count: opts.count }
  }
  if (opts.until instanceof Date) {
    return { kind: 'until', date: opts.until.getTime() }
  }
  return { kind: 'never' }
}

function extractWeekdays(byweekday: RRuleOptions['byweekday']): Weekday[] {
  if (!byweekday) return []
  const arr = Array.isArray(byweekday) ? byweekday : [byweekday]
  const keys: Weekday[] = []
  for (const w of arr) {
    const idx = typeof w === 'number' ? w : (w as { weekday?: number }).weekday
    if (typeof idx === 'number' && idx in RRULE_WEEKDAY_TO_KEY) {
      keys.push(RRULE_WEEKDAY_TO_KEY[idx])
    }
  }
  // 按 MO..SU 排序，便于稳定输出
  return WEEKDAYS.filter((d) => keys.includes(d))
}

function extractDaysOfMonth(bymonthday: RRuleOptions['bymonthday']): number[] {
  if (bymonthday == null) return []
  const arr = Array.isArray(bymonthday) ? bymonthday : [bymonthday]
  return arr.filter((d): d is number => typeof d === 'number')
}

function parseRRule(recurrenceRule: string, dtstart: number): RRule {
  const dtstartStr = new Date(dtstart)
    .toISOString()
    .replace(/[-:]/g, '')
    .replace(/\.\d{3}/, '')
  const rruleStr = `DTSTART:${dtstartStr}\nRRULE:${recurrenceRule}`
  return RRule.fromString(rruleStr)
}

// ─── Preview ─────────────────────────────────────────────────────────

/** RRuleDraft → 中文预览（用于 UI 显示） */
export function draftToPreview(draft: RRuleDraft): string {
  if (draft.kind === 'manual') return '手动触发'

  const prefix = buildPrefix(draft)
  const timeStr = 'time' in draft ? ` ${formatTime(draft.time)}` : ''
  const endStr = buildEndPreview(draft.end)
  return `${prefix}${timeStr}${endStr}`
}

const FREQ_UNIT: Record<FreqKind, string> = {
  minutely: '分钟',
  hourly: '小时',
  daily: '天',
  weekly: '周',
  monthly: '月',
}

function intervalWord(interval: number, kind: FreqKind): string {
  if (interval === 1) return ''
  if (interval === 2 && (kind === 'weekly' || kind === 'monthly')) return '两'
  return ` ${interval} `
}

function buildPrefix(draft: Exclude<RRuleDraft, { kind: 'manual' }>): string {
  const word = intervalWord(draft.interval, draft.kind)
  const unit = FREQ_UNIT[draft.kind]
  const base = `每${word}${unit}`.replace(/\s+/g, ' ').trim()

  if (draft.kind === 'weekly') {
    if (draft.weekdays.length === 0) return base
    const days = draft.weekdays.map((d) => `周${WEEKDAY_LABELS[d]}`).join('、')
    return `${base}的${days}`
  }
  if (draft.kind === 'monthly') {
    if (draft.daysOfMonth.length === 0) return base
    const days = draft.daysOfMonth.slice().sort(sortDaysOfMonth).map(formatDayOfMonth).join('、')
    return `${base}的 ${days}`
  }
  return base
}

function sortDaysOfMonth(a: number, b: number): number {
  // 负数（最后几天）排在正数后面
  if (a < 0 && b >= 0) return 1
  if (a >= 0 && b < 0) return -1
  return a - b
}

function formatDayOfMonth(day: number): string {
  if (day === -1) return '最后一天'
  if (day < 0) return `倒数第 ${-day} 天`
  return `${day} 号`
}

function buildEndPreview(end: RecurrenceEnd): string {
  if (end.kind === 'count') return `，重复 ${end.count} 次后结束`
  if (end.kind === 'until') {
    const d = new Date(end.date)
    const y = d.getFullYear()
    const m = String(d.getMonth() + 1).padStart(2, '0')
    const dd = String(d.getDate()).padStart(2, '0')
    return `，${y}-${m}-${dd} 后结束`
  }
  return ''
}

// ─── Validate ────────────────────────────────────────────────────────

/** 校验 draft 完整性，返回错误消息或 null */
export function validateDraft(draft: RRuleDraft): string | null {
  if (draft.kind === 'manual') return null
  if (draft.kind === 'weekly' && draft.weekdays.length === 0) {
    return '请至少选择一个星期'
  }
  if (draft.kind === 'monthly') {
    if (draft.daysOfMonth.length === 0) {
      return '请至少选择一个日期'
    }
    // BYMONTHDAY 合法范围 -31~31，不含 0
    const invalidDay = draft.daysOfMonth.find((d) => d === 0 || d < -31 || d > 31)
    if (invalidDay !== undefined) {
      return `日期 ${formatDayOfMonth(invalidDay)} 不合法`
    }
    // 日期不能重复
    if (new Set(draft.daysOfMonth).size !== draft.daysOfMonth.length) {
      return '日期不能重复'
    }
  }
  if (draft.end.kind === 'count' && draft.end.count < 1) {
    return '重复次数必须 ≥ 1'
  }
  return null
}

// ─── Time helpers ────────────────────────────────────────────────────

function formatTime(time: LocalTime): string {
  const h = String(time.hour).padStart(2, '0')
  const m = String(time.minute).padStart(2, '0')
  return `${h}:${m}`
}

function dtstartToLocalTime(dtstart: number): LocalTime {
  const d = new Date(dtstart)
  return { hour: d.getHours(), minute: d.getMinutes() }
}

function getWeekdayFromDate(date: Date): Weekday {
  // JS getDay(): 0=Sunday, 1=Monday, ..., 6=Saturday
  const map: Weekday[] = ['SU', 'MO', 'TU', 'WE', 'TH', 'FR', 'SA']
  return map[date.getDay()]
}
