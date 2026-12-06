/**
 * recurrence.ts — 重复任务的规则校验与时区换算
 *
 * 规则里的「周几 / 几号 / 几点」是**任务时区**的墙上时间，dtstart / nextRunAt 是 UTC 时刻。
 * 展开规则时先把 dtstart 换成任务时区的墙上时间，用 rrule 在墙上时间轴生成序列，再把每个
 * 结果换回 UTC（DST 见 timezone.ts）。MINUTELY / HOURLY 按 UTC 绝对间隔，不参与墙钟换算。
 *
 * 校验（assertSupportedRecurrenceRule）只用于创建 / 更新接口：存量任务里的历史规则不再校验，
 * 仍按上面的换算继续触发。
 */

import { RRule } from 'rrule'
import { RpcError } from './rpc.js'
import { isTimeZone, type WallParts, wallPartsInZone, zonedWallToEpoch } from './timezone.js'

/** 重复任务的默认智能体：1 个（兼任执行/审查）或 2 个（顺序即角色），不能重复。 */
export function assertRecurringAgentSelection(ids: readonly number[]): void {
  const unique = [...new Set(ids)]
  if (unique.length !== ids.length)
    throw new RpcError('InvalidParams', '同一个智能体不能同时占执行者和审查者')
  if (unique.length === 0) throw new RpcError('InvalidParams', '重复任务需要选择默认智能体')
  if (unique.length > 2) throw new RpcError('InvalidParams', '默认智能体最多一个执行者和一个审查者')
}

/**
 * 继任/替代实例共用的默认智能体：优先当前实例的执行者、审查者（顺序即角色），
 * 都没有（例如刚被移至待办）才沿用原系列。重复任务必须有默认智能体，取不到由调用方报错。
 */
export function successorRecurringAgentIds(task: {
  executorAgentId: number | null
  reviewerAgentId: number | null
  recurringAgentIds: number[]
}): number[] {
  const roles = [task.executorAgentId, task.reviewerAgentId].filter(
    (id): id is number => id !== null,
  )
  return roles.length > 0 ? [...new Set(roles)] : [...task.recurringAgentIds]
}

/** 规则入库前统一成大写：rrule 对 lowercase 的 BYDAY 会解析成 null，导致触发错误。 */
export function normalizeRecurrenceRule(rule: string): string {
  return rule.trim().toUpperCase()
}

export interface RecurringSchedule {
  recurrenceRule: string | null
  dtstart: number | null
  timezone: string
}

const DAY_MS = 86_400_000

const FREQUENCY_BY_NAME = new Map<string, number>([
  ['MINUTELY', RRule.MINUTELY],
  ['HOURLY', RRule.HOURLY],
  ['DAILY', RRule.DAILY],
  ['WEEKLY', RRule.WEEKLY],
  ['MONTHLY', RRule.MONTHLY],
])

const ALLOWED_FIELDS = new Set(['FREQ', 'INTERVAL', 'COUNT', 'UNTIL', 'BYDAY', 'BYMONTHDAY'])

const RULE_FORMAT_ERROR = '重复规则格式无效，只填 RRULE 内容，例如 FREQ=DAILY;INTERVAL=1'
const FREQUENCY_ERROR = '重复规则不支持该频率，只支持 MINUTELY、HOURLY、DAILY、WEEKLY、MONTHLY'
const BYDAY_FORMAT_ERROR = 'BYDAY 只支持 MO、TU、WE、TH、FR、SA、SU'
const BYMONTHDAY_ERROR = 'BYMONTHDAY 必须是 1~31 或 -1、-2'
const UNTIL_FORMAT_ERROR = 'UNTIL 必须是 UTC 时间，例如 UNTIL=20261231T000000Z'

/** IANA 时区名称；非法直接 InvalidParams。 */
export function assertTimeZone(timeZone: string): void {
  if (!isTimeZone(timeZone))
    throw new RpcError('InvalidParams', '时区无效，请使用 IANA 时区名称，例如 Asia/Shanghai')
}

/**
 * 校验新建 / 更新时允许的规则集合（与界面可视化构造器一一对应）。
 *
 * 只接受 FREQ / INTERVAL / COUNT / UNTIL / BYDAY / BYMONTHDAY；周规则必须带 BYDAY，
 * 月规则必须带 BYMONTHDAY（1~31 或 -1、-2）；COUNT 与 UNTIL 互斥。
 */
export function assertSupportedRecurrenceRule(rule: string, now = Date.now()): void {
  const text = rule.trim()
  if (!text || /[\r\n]/.test(text) || /^RRULE:/i.test(text) || text.includes(':'))
    throw new RpcError('InvalidParams', RULE_FORMAT_ERROR)
  const fields = new Map<string, string>()
  for (const segment of text.split(';')) {
    const separator = segment.indexOf('=')
    if (separator <= 0) throw new RpcError('InvalidParams', RULE_FORMAT_ERROR)
    const key = segment.slice(0, separator).trim().toUpperCase()
    const value = segment
      .slice(separator + 1)
      .trim()
      .toUpperCase()
    if (!key || !value || fields.has(key)) throw new RpcError('InvalidParams', RULE_FORMAT_ERROR)
    fields.set(key, value)
  }
  const frequencyName = fields.get('FREQ')
  if (frequencyName === undefined) throw new RpcError('InvalidParams', RULE_FORMAT_ERROR)
  const frequency = FREQUENCY_BY_NAME.get(frequencyName)
  if (frequency === undefined) throw new RpcError('InvalidParams', FREQUENCY_ERROR)
  for (const key of fields.keys()) {
    if (ALLOWED_FIELDS.has(key)) continue
    throw new RpcError('InvalidParams', `重复规则不支持 ${key}，触发时刻请用 dtstart 指定`)
  }
  const interval = fields.get('INTERVAL')
  if (interval !== undefined && !/^[1-9]\d*$/.test(interval))
    throw new RpcError('InvalidParams', 'INTERVAL 必须是正整数')
  const count = fields.get('COUNT')
  if (count !== undefined && !/^[1-9]\d*$/.test(count))
    throw new RpcError('InvalidParams', 'COUNT 必须是正整数')
  const untilText = fields.get('UNTIL')
  if (count !== undefined && untilText !== undefined)
    throw new RpcError('InvalidParams', 'COUNT 和 UNTIL 只能设置一个')
  let until: number | null = null
  if (untilText !== undefined) {
    if (!/^\d{8}T\d{6}Z$/.test(untilText)) throw new RpcError('InvalidParams', UNTIL_FORMAT_ERROR)
    const iso = `${untilText.slice(0, 4)}-${untilText.slice(4, 6)}-${untilText.slice(6, 8)}T${untilText.slice(9, 11)}:${untilText.slice(11, 13)}:${untilText.slice(13, 15)}Z`
    until = Date.parse(iso)
    if (!Number.isFinite(until)) throw new RpcError('InvalidParams', UNTIL_FORMAT_ERROR)
  }
  const bydayText = fields.get('BYDAY')
  if (bydayText !== undefined) {
    if (frequency !== RRule.WEEKLY)
      throw new RpcError('InvalidParams', 'BYDAY 只能用于 FREQ=WEEKLY')
    const seen = new Set<string>()
    for (const day of bydayText.split(',')) {
      if (!/^(MO|TU|WE|TH|FR|SA|SU)$/.test(day))
        throw new RpcError('InvalidParams', BYDAY_FORMAT_ERROR)
      if (seen.has(day)) throw new RpcError('InvalidParams', 'BYDAY 不能重复')
      seen.add(day)
    }
  }
  const bymonthdayText = fields.get('BYMONTHDAY')
  if (bymonthdayText !== undefined) {
    if (frequency !== RRule.MONTHLY)
      throw new RpcError('InvalidParams', 'BYMONTHDAY 只能用于 FREQ=MONTHLY')
    const seen = new Set<number>()
    for (const raw of bymonthdayText.split(',')) {
      if (!/^-?\d+$/.test(raw)) throw new RpcError('InvalidParams', BYMONTHDAY_ERROR)
      const day = Number(raw)
      if (!(day === -1 || day === -2 || (day >= 1 && day <= 31)))
        throw new RpcError('InvalidParams', BYMONTHDAY_ERROR)
      if (seen.has(day)) throw new RpcError('InvalidParams', 'BYMONTHDAY 不能重复')
      seen.add(day)
    }
  }
  // 必填项放在字段归属校验之后：同时写错时先报更具体的那条。
  if (frequency === RRule.WEEKLY && bydayText === undefined)
    throw new RpcError('InvalidParams', '每周重复规则需要 BYDAY，例如 FREQ=WEEKLY;BYDAY=MO')
  if (frequency === RRule.MONTHLY && bymonthdayText === undefined)
    throw new RpcError(
      'InvalidParams',
      '每月重复规则需要 BYMONTHDAY，例如 FREQ=MONTHLY;BYMONTHDAY=15',
    )
  if (until !== null && until < now) throw new RpcError('InvalidParams', '结束日期不能早于今天')
}

/** 创建 / 更新写入前的完整校验：时区、规则与 dtstart 的配对、规则文法。 */
export function assertSchedule(schedule: RecurringSchedule, now = Date.now()): void {
  assertTimeZone(schedule.timezone)
  if (schedule.recurrenceRule === null) {
    if (schedule.dtstart !== null)
      throw new RpcError('InvalidParams', '定时重复任务必须提供 recurrenceRule 和 dtstart')
    return
  }
  if (schedule.dtstart === null)
    throw new RpcError('InvalidParams', '定时重复任务必须提供 recurrenceRule 和 dtstart')
  assertSupportedRecurrenceRule(schedule.recurrenceRule, now)
}

/** 重复任务从 dtstart 起的第一次触发；手动重复任务（无规则）为 null。 */
export function recurringCursor(input: RecurringSchedule & { enabled: boolean }): number | null {
  if (!input.enabled) return null
  if (input.recurrenceRule === null && input.dtstart === null) return null
  if (input.recurrenceRule === null || input.dtstart === null)
    throw new RpcError('InvalidParams', '定时重复任务必须提供 recurrenceRule 和 dtstart')
  return nextOccurrence(input, input.dtstart - 1)
}

/** 下一次触发（严格晚于 after）；没有下一次为 null。 */
export function nextOccurrence(schedule: RecurringSchedule, after: number): number | null {
  if (schedule.recurrenceRule === null || schedule.dtstart === null) return null
  const options = parseOptions(schedule.recurrenceRule)
  if (options.freq === RRule.MINUTELY || options.freq === RRule.HOURLY)
    return absoluteNext(schedule, options, after)
  return wallClockNext(schedule, options, after)
}

function parseOptions(rule: string): ReturnType<typeof RRule.parseString> {
  try {
    return RRule.parseString(rule)
  } catch {
    throw new RpcError('InvalidParams', 'RRULE 无效')
  }
}

function absoluteNext(
  schedule: RecurringSchedule,
  options: ReturnType<typeof RRule.parseString>,
  after: number,
): number | null {
  const dtstart = schedule.dtstart as number
  const unit = options.freq === RRule.MINUTELY ? 60_000 : 3_600_000
  const step = unit * (options.interval ?? 1)
  const count = typeof options.count === 'number' ? options.count : null
  const until = options.until instanceof Date ? options.until.getTime() : null
  let index = Math.max(0, Math.ceil((after - dtstart) / step))
  for (;;) {
    if (count !== null && index >= count) return null
    const at = dtstart + index * step
    if (until !== null && at > until) return null
    if (at > after) return at
    index += 1
  }
}

function toFloating(wall: WallParts): number {
  return Date.UTC(wall.year, wall.month - 1, wall.day, wall.hour, wall.minute, wall.second)
}

function fromFloating(date: Date): WallParts {
  return {
    year: date.getUTCFullYear(),
    month: date.getUTCMonth() + 1,
    day: date.getUTCDate(),
    hour: date.getUTCHours(),
    minute: date.getUTCMinutes(),
    second: date.getUTCSeconds(),
  }
}

function wallClockNext(
  schedule: RecurringSchedule,
  options: ReturnType<typeof RRule.parseString>,
  after: number,
): number | null {
  const timeZone = schedule.timezone
  const floatingStart = toFloating(wallPartsInZone(timeZone, schedule.dtstart as number))
  const untilEpoch = options.until instanceof Date ? options.until.getTime() : null
  const floatingUntil =
    untilEpoch === null ? null : new Date(toFloating(wallPartsInZone(timeZone, untilEpoch)))
  const rule = new RRule({
    ...options,
    dtstart: new Date(floatingStart),
    until: floatingUntil,
  })
  const floatingAfter = toFloating(wallPartsInZone(timeZone, after))
  let cursor = new Date(floatingAfter - DAY_MS)
  for (let guard = 0; guard < 2000; guard += 1) {
    const occurrence = rule.after(cursor, true)
    if (!occurrence) return null
    const epoch = zonedWallToEpoch(timeZone, fromFloating(occurrence))
    if (untilEpoch !== null && epoch > untilEpoch) return null
    if (epoch > after) return epoch
    cursor = new Date(occurrence.getTime() + 1000)
  }
  throw new RpcError('InvalidParams', 'RRULE 无法计算下一次触发')
}
