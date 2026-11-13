import { describe, expect, it } from 'vitest'
import {
  CONTEXT_REMINDER_PERCENT,
  CONTEXT_REMINDER_RATIO,
  CONTEXT_REMINDER_RESET_DROP_PERCENT,
  CONTEXT_REMINDER_STEP_PERCENT,
  CONTEXT_RESET_REMINDER,
  resolveContextReminderPercent,
  shouldRemindContextUsage,
} from '../../src/services/context-reminder'

describe('上下文用量提醒判定', () => {
  it('提醒阈值锚定压缩阈值的 80%', () => {
    expect(CONTEXT_REMINDER_RATIO).toBe(0.8)
    expect(CONTEXT_REMINDER_RESET_DROP_PERCENT).toBe(10)
    expect(resolveContextReminderPercent(50)).toBe(40)
    expect(resolveContextReminderPercent(60)).toBe(48)
    expect(resolveContextReminderPercent(70)).toBe(56)
    expect(resolveContextReminderPercent(80)).toBe(64)
    expect(resolveContextReminderPercent(null)).toBe(50)
    expect(resolveContextReminderPercent(undefined)).toBe(50)
    expect(shouldRemindContextUsage(39.9, null, 40)).toBe(false)
    expect(shouldRemindContextUsage(40, null, 40)).toBe(true)
  })

  it('首次提醒在 50% 及以上，49.9% 不提醒', () => {
    expect(CONTEXT_REMINDER_PERCENT).toBe(50)
    expect(shouldRemindContextUsage(49.9, null)).toBe(false)
    expect(shouldRemindContextUsage(50, null)).toBe(true)
    expect(shouldRemindContextUsage(80, null)).toBe(true)
  })

  it('提醒过之后要再涨 20 个百分点才提醒', () => {
    expect(CONTEXT_REMINDER_STEP_PERCENT).toBe(20)
    expect(shouldRemindContextUsage(55, 50)).toBe(false)
    expect(shouldRemindContextUsage(69.9, 50)).toBe(false)
    expect(shouldRemindContextUsage(70, 50)).toBe(true)
    expect(shouldRemindContextUsage(90, 70)).toBe(true)
  })

  it('用量回落后不重复提醒，也不倒退', () => {
    expect(shouldRemindContextUsage(16, 70)).toBe(false)
    expect(shouldRemindContextUsage(49, 20)).toBe(false)
  })

  it('非数值不提醒', () => {
    expect(shouldRemindContextUsage(Number.NaN, null)).toBe(false)
    expect(shouldRemindContextUsage(Number.POSITIVE_INFINITY, null)).toBe(false)
  })

  it('文案与负责人定稿逐字一致', () => {
    expect(CONTEXT_RESET_REMINDER).toBe(
      '系统提示：如果你感到疲惫/思绪混乱/上下文太长/难以继续工作，需要重置时先发一条简短交接评论，再执行 beecodeai session reset 重置会话，结束本轮后生效。无需重置则忽略本提示。',
    )
  })
})
