/**
 * recurring-rule — RRULE 计算的核心工具函数
 *
 * 设计要点：
 * - RRULE 与 DTSTART 在 DB 中分离存储（recurrence_rule + dtstart 两个字段）
 * - 计算时临时拼接为完整 RRULE 字符串（rrule 库需要 DTSTART）
 * - dtstart 在每次触发后推进到上次 occurrence，保证 rule.after() 性能（O(跨度/interval)）
 * - 推进 dtstart 是安全的，因为推进目标是 RRULE 的 occurrence（BYxxx 隐含字段不变）
 */

import rrule from 'rrule'

const { rrulestr } = rrule

/**
 * 把 dtstart（epoch ms）格式化为 RFC 5545 的 DTSTART 值（UTC，无连字符）。
 *
 * 例：1718841600000 → "20240620T000000Z"
 */
function formatDtstart(dtstart: number): string {
  return new Date(dtstart)
    .toISOString()
    .replace(/[-:]/g, '')
    .replace(/\.\d{3}Z/, 'Z')
}

/**
 * 拼接完整 RRULE 字符串（含 DTSTART 行），用于传给 rrulestr 解析。
 *
 * @param recurrenceRule RRULE 规则部分（不含 DTSTART），如 "FREQ=DAILY;INTERVAL=1"
 * @param dtstart 起始时间（epoch ms，UTC）
 * @returns "DTSTART:20240620T000000Z\nRRULE:FREQ=DAILY;INTERVAL=1"
 */
export function buildFullRrule(recurrenceRule: string, dtstart: number): string {
  return `DTSTART:${formatDtstart(dtstart)}\nRRULE:${recurrenceRule}`
}

/**
 * 计算严格大于 afterTime 的下一个 occurrence。
 *
 * @param recurrenceRule RRULE 规则部分（不含 DTSTART）
 * @param dtstart 起始时间（epoch ms，UTC）
 * @param afterTime 参考时间（epoch ms），返回的 occurrence 严格大于此值
 * @returns 下次 occurrence 的 epoch ms，或 null（RRULE 已终止或无效）
 */
export function calculateNextRunAt(
  recurrenceRule: string,
  dtstart: number,
  afterTime: number,
): number | null {
  try {
    const rule = rrulestr(buildFullRrule(recurrenceRule, dtstart))
    const next = rule.after(new Date(afterTime), false)
    return next ? next.getTime() : null
  } catch (e) {
    console.error('[recurring-rule] Failed to calculate next run:', e)
    return null
  }
}

/**
 * 计算下次 occurrence，并推进 dtstart 到该 occurrence（性能保证）。
 *
 * dtstart 推进原理：
 * - rrule 的 `rule.after(now)` 从 dtstart 开始迭代，性能 = O((now - dtstart) / interval)
 * - dtstart 越接近 now，性能越好
 * - 把 dtstart 推进到 next occurrence 后，下次计算就是 O(1) 步
 * - 推进到 RRULE 的 occurrence 是安全的（隐含 BYxxx 字段不变）
 *
 * @returns
 *   - 成功：{ newDtstart, nextRunAt }，newDtstart 是下次 occurrence（推进后的 dtstart）
 *   - RRULE 已终止：{ newDtstart: 原 dtstart, nextRunAt: null }
 *   - 解析失败：null
 */
export function advanceAndCalcNext(
  recurrenceRule: string,
  dtstart: number,
  afterTime: number,
): { newDtstart: number; nextRunAt: number | null } | null {
  try {
    const rule = rrulestr(buildFullRrule(recurrenceRule, dtstart))
    const next = rule.after(new Date(afterTime), false)

    if (!next) {
      // RRULE 已终止（COUNT/UNTIL 到期），dtstart 保持不变
      return { newDtstart: dtstart, nextRunAt: null }
    }

    // 推进 dtstart 到 next（保证下次计算性能）
    return { newDtstart: next.getTime(), nextRunAt: next.getTime() }
  } catch (e) {
    console.error('[recurring-rule] Failed to advance rule:', e)
    return null
  }
}
