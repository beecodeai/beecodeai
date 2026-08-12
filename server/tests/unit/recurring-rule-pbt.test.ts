/**
 * recurring-rule PBT — 用 fast-check 验证 RRULE 计算的属性
 *
 * 被测代码：daemon/src/services/recurring-rule.ts
 * - calculateNextRunAt: 计算下一个 occurrence
 * - advanceAndCalcNext:  计算并推进 dtstart
 *
 * 注意：afterTime 需要限制在 dtstart 附近（±30天），
 * 因为 rule.after() 从 dtstart 逐次迭代到 afterTime，
 * 间隔太大会导致性能问题（几百万次迭代）。
 *
 * 属性：
 * 1. calculateNextRunAt 返回的 occurrence 严格大于 afterTime
 * 2. advanceAndCalcNext 的 newDtstart == nextRunAt（规则未终止时）
 * 3. 相同参数多次调用结果一致（确定性）
 * 4. DAILY interval=1 每次推进是 +1 天
 */
import fc from 'fast-check'
import { describe, it } from 'vitest'
import { advanceAndCalcNext, calculateNextRunAt } from '../../src/services/recurring-rule'

// ─── helpers ───────────────────────────────────────────────────────────

/** RRULE FREQ 关键词 */
const freqArb = fc.oneof(
  fc.constant('MINUTELY'),
  fc.constant('HOURLY'),
  fc.constant('DAILY'),
  fc.constant('WEEKLY'),
  fc.constant('MONTHLY'),
)

/** INTERVAL 1-30 */
const intervalArb = fc.integer({ min: 1, max: 30 })

/** 构建有效的 RRULE 字符串 */
function buildRule(freq: string, interval: number, extra?: string): string {
  const parts = [`FREQ=${freq}`]
  if (interval > 1) parts.push(`INTERVAL=${interval}`)
  if (extra) parts.push(extra)
  return parts.join(';')
}

/** dtstart epoch ms（2025 年范围内） */
const dtstartArb = fc.integer({ min: 1_720_000_000_000, max: 1_750_000_000_000 })

/** afterTime 相对 dtstart 的偏移（-1天 ~ +30天，限制迭代步数） */
const offsetArb = fc.integer({ min: -86_400_000, max: 2_592_000_000 })

// ─── 测试 ──────────────────────────────────────────────────────────────

describe('recurring-rule — PBT', () => {
  // 属性 1: nextRunAt 严格大于 afterTime
  it('calculateNextRunAt 返回严格大于 afterTime 的值', () => {
    fc.assert(
      fc.property(
        freqArb,
        intervalArb,
        dtstartArb,
        offsetArb,
        (freq, interval, dtstart, offset) => {
          const afterTime = dtstart + offset
          const rule = buildRule(freq, interval)
          const next = calculateNextRunAt(rule, dtstart, afterTime)

          if (next !== null) {
            // next 必须严格大于 afterTime
            if (next <= afterTime) return false
          }
          // null 是合法的（COUNT 用完 / UNTIL 到期）
          return true
        },
      ),
      { numRuns: 200 },
    )
  })

  // 属性 2: advanceAndCalcNext 的 newDtstart == nextRunAt（规则未终止时）
  it('advanceAndCalcNext 的 newDtstart == nextRunAt（未终止时）', () => {
    fc.assert(
      fc.property(
        freqArb,
        intervalArb,
        dtstartArb,
        offsetArb,
        (freq, interval, dtstart, offset) => {
          const afterTime = dtstart + offset
          const rule = buildRule(freq, interval)
          const result = advanceAndCalcNext(rule, dtstart, afterTime)

          if (result === null) {
            // 解析失败
            return true
          }

          if (result.nextRunAt === null) {
            // 已终止：newDtstart 应保持原值
            return result.newDtstart === dtstart
          }

          // 未终止：两者应相等
          return result.newDtstart === result.nextRunAt
        },
      ),
      { numRuns: 200 },
    )
  })

  // 属性 3: 确定性
  it('calculateNextRunAt 是确定性的', () => {
    fc.assert(
      fc.property(
        freqArb,
        intervalArb,
        dtstartArb,
        offsetArb,
        (freq, interval, dtstart, offset) => {
          const afterTime = dtstart + offset
          const rule = buildRule(freq, interval)
          const r1 = calculateNextRunAt(rule, dtstart, afterTime)
          const r2 = calculateNextRunAt(rule, dtstart, afterTime)
          return r1 === r2
        },
      ),
      { numRuns: 200 },
    )
  })

  // 属性 4: DAILY interval=1 每次推进是 +1 天
  it('DAILY interval=1 每次推进是 +1 天', () => {
    fc.assert(
      fc.property(dtstartArb, (dtstart) => {
        const rule = 'FREQ=DAILY'
        const result = advanceAndCalcNext(rule, dtstart, dtstart)

        if (result === null || result.nextRunAt === null) return false

        const expected = dtstart + 24 * 60 * 60 * 1000
        return Math.abs(result.nextRunAt - expected) < 1000
      }),
      { numRuns: 200 },
    )
  })
})
