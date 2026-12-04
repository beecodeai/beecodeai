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
import { canDescribeRule, describeRrule } from './rrule-utils'
import {
  deviceTimeZone,
  endOfDayInZone,
  wallPartsInZone,
  zonedDateNoonInDevice,
  zonedWallToEpoch,
} from './timezone'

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
  timeZone: string = deviceTimeZone(),
  now: Date = new Date(),
): { recurrenceRule: string | null; dtstart: number | null } {
  if (draft.kind === 'manual') {
    return { recurrenceRule: null, dtstart: null }
  }

  const dtstart = computeDtstart(draft, now, timeZone)
  const rule = buildRRuleObject(draft, new Date(dtstart), timeZone)

  return {
    recurrenceRule: extractRuleString(rule),
    dtstart,
  }
}

function computeDtstart(
  draft: Exclude<RRuleDraft, { kind: 'manual' }>,
  now: Date,
  timeZone: string,
): number {
  // 分钟 / 小时规则按绝对间隔，从此刻开始，不参与墙钟换算。
  if (draft.kind === 'minutely' || draft.kind === 'hourly') {
    return now.getTime()
  }
  return computeNextWallDtstart(draft.time, now, timeZone)
}

function computeNextWallDtstart(time: LocalTime, now: Date, timeZone: string): number {
  const wall = wallPartsInZone(timeZone, now.getTime())
  let candidate = zonedWallToEpoch(timeZone, {
    year: wall.year,
    month: wall.month,
    day: wall.day,
    hour: time.hour,
    minute: time.minute,
    second: 0,
  })
  if (candidate <= now.getTime()) {
    // 用任务时区的日历日推明天，跨时区时不会错一天。
    const tomorrow = new Date(Date.UTC(wall.year, wall.month - 1, wall.day + 1))
    candidate = zonedWallToEpoch(timeZone, {
      year: tomorrow.getUTCFullYear(),
      month: tomorrow.getUTCMonth() + 1,
      day: tomorrow.getUTCDate(),
      hour: time.hour,
      minute: time.minute,
      second: 0,
    })
  }
  return candidate
}

function buildRRuleObject(
  draft: Exclude<RRuleDraft, { kind: 'manual' }>,
  dtstart: Date,
  timeZone: string,
): RRule {
  const baseOptions: Partial<RRuleOptions> = { dtstart }
  const endOpts = buildEndOptions(draft.end, timeZone)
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

function buildEndOptions(
  end: RecurrenceEnd,
  timeZone: string,
): Partial<Pick<RRuleOptions, 'count' | 'until'>> {
  if (end.kind === 'count') return { count: end.count }
  if (end.kind === 'until') {
    // 结束日期是用户选的日历日；按任务时区当天 23:59:59 结束，当天最后一次也算在内。
    const until = endOfDayInZone(new Date(end.date), timeZone)
    return { until: new Date(until) }
  }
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
  timeZone: string = deviceTimeZone(),
  now: Date = new Date(),
): RRuleDraft {
  if (recurrenceRule === null || dtstart === null) {
    return { kind: 'manual' }
  }

  try {
    const rule = parseRRule(recurrenceRule, dtstart)
    const opts = rule.origOptions
    return optionsToDraft(opts, dtstart, timeZone, now)
  } catch {
    // 解析失败回退到默认 hourly
    return createDefaultDraft()
  }
}

/**
 * 这条规则能否用可视化构造器表达。
 *
 * YEARLY、带 BYHOUR / BYMONTH 等字段、序数 BYDAY 的规则都表达不了：回填会落到默认草稿，
 * 弹层也不能假装它就是当前规则。
 */
export function isDraftRepresentable(recurrenceRule: string | null): boolean {
  if (recurrenceRule === null) return false
  try {
    const opts = parseRRule(recurrenceRule, 0).origOptions
    if (opts.freq === RRule.YEARLY) return false
    return canDescribeRule(recurrenceRule)
  } catch {
    return false
  }
}

function optionsToDraft(
  opts: Partial<RRuleOptions>,
  dtstart: number,
  timeZone: string,
  now: Date,
): RRuleDraft {
  const interval = typeof opts.interval === 'number' ? opts.interval : 1
  const end = optionsToEnd(opts, timeZone)
  // 回填与展示同一口径：时间取任务时区的墙上时间。
  const wall = wallPartsInZone(timeZone, dtstart)
  const time: LocalTime = { hour: wall.hour, minute: wall.minute }
  const nowWall = wallPartsInZone(timeZone, now.getTime())

  switch (opts.freq) {
    case RRule.MINUTELY:
      return { kind: 'minutely', interval, end }
    case RRule.HOURLY:
      return { kind: 'hourly', interval, end }
    case RRule.DAILY:
      return { kind: 'daily', interval, time, end }
    case RRule.WEEKLY: {
      const weekdays = extractWeekdays(opts.byweekday ?? null)
      const fallback = [getWeekdayFromWall(nowWall.year, nowWall.month, nowWall.day)]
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
      const fallback = [nowWall.day]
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

function optionsToEnd(opts: Partial<RRuleOptions>, timeZone: string): RecurrenceEnd {
  if (typeof opts.count === 'number') {
    return { kind: 'count', count: opts.count }
  }
  if (opts.until instanceof Date) {
    // 日期选择器按设备日历显示，所以把任务时区的结束日映射成设备本地的同一天正午。
    return { kind: 'until', date: zonedDateNoonInDevice(opts.until.getTime(), timeZone).getTime() }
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
/**
 * 草稿 → 人类可读摘要（全产品唯一实现）。
 *
 * 走和已保存任务同一个 describeRrule：short 给胶囊 / 详情行（只频率+时间），
 * full 给弹层预览（追加结束条件）。三处共用同一措辞，不另写第二套。
 */
export function draftToSummary(
  draft: RRuleDraft,
  variant: 'short' | 'full' = 'short',
  timeZone: string = deviceTimeZone(),
): string {
  if (draft.kind === 'manual') return '手动触发'
  const { recurrenceRule, dtstart } = draftToRrule(draft, timeZone)
  return describeRrule(recurrenceRule, dtstart, variant, timeZone)
}

function formatDayOfMonth(day: number): string {
  if (day === -1) return '最后一天'
  if (day < 0) return `倒数第 ${-day} 天`
  return `${day} 号`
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

function getWeekdayFromWall(year: number, month: number, day: number): Weekday {
  // 墙上日历日的星期：把年月日当成 UTC 求 getUTCDay，避免设备时区把日期推走。
  const map: Weekday[] = ['SU', 'MO', 'TU', 'WE', 'TH', 'FR', 'SA']
  return map[new Date(Date.UTC(year, month - 1, day)).getUTCDay()]
}

function getWeekdayFromDate(date: Date): Weekday {
  // JS getDay(): 0=Sunday, 1=Monday, ..., 6=Saturday
  const map: Weekday[] = ['SU', 'MO', 'TU', 'WE', 'TH', 'FR', 'SA']
  return map[date.getDay()]
}
