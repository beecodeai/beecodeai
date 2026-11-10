/**
 * CLI 输出格式化模块
 *
 * 默认（非 --json）输出统一为 TOON：命令把结果投影成「字段名 -> 原值」的纯数据，
 * 编码前由 encodeOutput 统一做一次时间戳归一（字段名命中清单且值为 epoch ms -> ISO 8601）。
 * --json 由 output() 直接输出 pretty JSON 全量结果，不经过本模块。
 */

import { encode as encodeToon } from '@toon-format/toon'

/**
 * 需要按 ISO 8601 展示的时间戳字段。
 *
 * 这些字段在默认输出里是 epoch ms；编码前统一转成本地时间 + 显式偏移
 * （如 2026-09-22T22:03:10+08:00）。不在清单里的数字字段保持原值。
 */
export const TIMESTAMP_FIELDS: ReadonlySet<string> = new Set([
  'createdAt',
  'updatedAt',
  'closedAt',
  'desiredEndedAt',
  'lastStatusAt',
  'lastTriggeredAt',
  'nextRunAt',
  'startedAt',
  'finishedAt',
  'autoFollowUpLastActivityAt',
  'dtstart',
])

/** 把 epoch ms 转成本地时间 + 显式偏移的 ISO 8601。 */
export function formatTimestamp(ts: number): string {
  const date = new Date(ts)
  const pad = (value: number): string => String(value).padStart(2, '0')
  const offsetMinutes = -date.getTimezoneOffset()
  const sign = offsetMinutes >= 0 ? '+' : '-'
  const absolute = Math.abs(offsetMinutes)
  const local =
    `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}` +
    `T${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`
  return `${local}${sign}${pad(Math.floor(absolute / 60))}:${pad(absolute % 60)}`
}

/**
 * 按字段名从对象取值，只做字段选择。
 *
 * - undefined 字段省略（保持列表行字段一致，TOON 才能走紧凑的表格形式）；
 * - 值原样保留（null / 数组 / 嵌套对象 / epoch ms 都不改写）；
 * - 时间戳归一由 encodeOutput 对所有默认输出统一完成。
 */
export function pickFields(
  value: Record<string, unknown>,
  fields: readonly string[],
): Record<string, unknown> {
  const result: Record<string, unknown> = {}
  for (const key of fields) {
    const raw = value[key]
    if (raw === undefined) continue
    result[key] = raw
  }
  return result
}

/** 对数组逐项按字段名投影；非数组 fail-loud，不用空数组掩盖上游缺陷。 */
export function pickList(
  items: readonly Record<string, unknown>[],
  fields: readonly string[],
): Record<string, unknown>[] {
  if (!Array.isArray(items)) {
    throw new Error('pickList: 期望数据行数组，实际收到非数组或非对象行')
  }
  return items.map((item) => pickFields(item, fields))
}

/**
 * 递归把命中时间戳字段名的 number 转 ISO 8601；其他类型/字段原样。
 *
 * 放在编码出口而不是 pickFields 内，保证投影命令与原始输出命令（task events、
 * session context-usage、pr view、daemon resource 等）走同一条共享规则。
 *
 * 不抛异常：只对 number 调用 formatTimestamp，new Date(number) 与本地 getter 对
 * 任意 number 都不抛（Invalid Date 只会产出字符串），null/string 等直接透传。
 */
function normalizeTimestamps(value: unknown): unknown {
  if (Array.isArray(value)) return value.map((item) => normalizeTimestamps(item))
  if (value !== null && typeof value === 'object') {
    const result: Record<string, unknown> = {}
    for (const [key, child] of Object.entries(value)) {
      result[key] =
        TIMESTAMP_FIELDS.has(key) && typeof child === 'number'
          ? formatTimestamp(child)
          : normalizeTimestamps(child)
    }
    return result
  }
  return value
}

/** 用 TOON 编码默认输出；编码前统一做时间戳归一。 */
export function encodeOutput(value: unknown): string {
  return encodeToon(normalizeTimestamps(value))
}
