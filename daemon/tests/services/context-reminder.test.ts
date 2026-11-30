import { describe, expect, it } from 'vitest'
import {
  CONTEXT_REMINDER_PERCENT,
  CONTEXT_REMINDER_RATIOS,
  CONTEXT_REMINDER_RESET_DROP_PERCENT,
  CONTEXT_REMINDER_STEP_PERCENT,
  CONTEXT_RESET_REMINDER,
  decideContextReminder,
  resolveContextReminderPercents,
} from '../../src/services/context-reminder'

const INITIAL = { passedThresholds: 0, lastPercent: null }

describe('上下文用量提醒判定', () => {
  it('提醒阈值锚定压缩阈值的 60% 和 80%', () => {
    expect(CONTEXT_REMINDER_RATIOS).toEqual([0.6, 0.8])
    expect(CONTEXT_REMINDER_RESET_DROP_PERCENT).toBe(10)
    expect(resolveContextReminderPercents(50)).toEqual([30, 40])
    expect(resolveContextReminderPercents(60)).toEqual([36, 48])
    expect(resolveContextReminderPercents(70)).toEqual([42, 56])
    expect(resolveContextReminderPercents(80)).toEqual([48, 64])
    expect(resolveContextReminderPercents(null)).toEqual([30, 40])
    expect(resolveContextReminderPercents(undefined)).toEqual([30, 40])
  })

  it('没有压缩能力时回退到 30% 和 40%：29.9% 不提醒，30% 提醒', () => {
    expect(CONTEXT_REMINDER_PERCENT).toBe(50)
    expect(decideContextReminder(29.9, INITIAL, [30, 40]).remind).toBe(false)
    expect(decideContextReminder(30, INITIAL, [30, 40])).toEqual({
      remind: true,
      passedThresholds: 1,
      lastPercent: 30,
    })
  })

  it('两个阈值各提醒一次：40% 是第二次', () => {
    const first = decideContextReminder(30, INITIAL, [30, 40])
    expect(decideContextReminder(39.9, first, [30, 40]).remind).toBe(false)
    const second = decideContextReminder(40, first, [30, 40])
    expect(second).toEqual({ remind: true, passedThresholds: 2, lastPercent: 40 })
  })

  it('一次 turn 跨过两个阈值只提醒一次，按已过的最高阈值记基线', () => {
    expect(decideContextReminder(45, INITIAL, [30, 40])).toEqual({
      remind: true,
      passedThresholds: 2,
      lastPercent: 45,
    })
  })

  it('两次锚定提醒之后，每再涨 20 个百分点提醒一次', () => {
    expect(CONTEXT_REMINDER_STEP_PERCENT).toBe(20)
    const state = { passedThresholds: 2, lastPercent: 45 }
    expect(decideContextReminder(64.9, state, [30, 40]).remind).toBe(false)
    expect(decideContextReminder(65, state, [30, 40])).toEqual({
      remind: true,
      passedThresholds: 2,
      lastPercent: 65,
    })
    expect(
      decideContextReminder(85, { passedThresholds: 2, lastPercent: 65 }, [30, 40]).remind,
    ).toBe(true)
  })

  it('大幅回落重新从第一个阈值开始；小波动不重置', () => {
    const afterReminder = { passedThresholds: 2, lastPercent: 45 }
    // 只回落 5 个百分点：不重置，也不提醒。
    const smallDrop = decideContextReminder(40, afterReminder, [30, 40])
    expect(smallDrop.remind).toBe(false)
    expect(smallDrop.passedThresholds).toBe(2)
    expect(smallDrop.lastPercent).toBe(45)

    // 回落 15 个百分点：视为新周期，34% 已越过第一个阈值。
    const bigDrop = decideContextReminder(34, afterReminder, [30, 40])
    expect(bigDrop).toEqual({ remind: true, passedThresholds: 1, lastPercent: 34 })
  })

  it('非数值不提醒', () => {
    expect(decideContextReminder(Number.NaN, INITIAL, [30, 40]).remind).toBe(false)
    expect(decideContextReminder(Number.POSITIVE_INFINITY, INITIAL, [30, 40]).remind).toBe(false)
  })

  it('文案与负责人定稿逐字一致', () => {
    expect(CONTEXT_RESET_REMINDER).toBe(
      '系统提示：如果你感到疲惫/思绪混乱/上下文太长/难以继续工作，需要重置时先发一条简短交接评论，再执行 beecodeai session reset 重置会话，结束本轮后生效。无需重置则忽略本提示。',
    )
  })
})
