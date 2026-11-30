/**
 * 上下文用量提醒（task 44793 / 44855 / 45318）。
 *
 * 阈值锚定 Agent 的压缩阈值：压缩阈值的 60% 和 80% 各提醒一次
 * （DSH 未配置、按默认 60% 时是 36% 和 48%；没有压缩能力的 runtime 回退按 50%，即 30% 和 40%）。
 * 只在 turn 终态判定；两次锚定提醒之后，每再涨 20 个百分点提醒一次，给没有压缩能力的 runtime 兜底。
 * 文案由负责人定稿，逐字使用；这里不含任何用量数字——数字由 Agent 自己用
 * `beecodeai session context-usage` 查。
 */
export const CONTEXT_REMINDER_PERCENT = 50
export const CONTEXT_REMINDER_STEP_PERCENT = 20

/** 两级锚定阈值占 Agent 压缩阈值的比例（升序）。 */
export const CONTEXT_REMINDER_RATIOS = [0.6, 0.8] as const

/** 上下文大幅回落（压缩/裁剪）超过这个百分点时，清掉“上次提醒用量”基线。 */
export const CONTEXT_REMINDER_RESET_DROP_PERCENT = 10

export const CONTEXT_RESET_REMINDER =
  '系统提示：如果你感到疲惫/思绪混乱/上下文太长/难以继续工作，需要重置时先发一条简短交接评论，再执行 beecodeai session reset 重置会话，结束本轮后生效。无需重置则忽略本提示。'

/** 提醒阈值（升序）：优先锚定 Agent 压缩阈值的 60% 和 80%；没有配置时回退到 50%。 */
export function resolveContextReminderPercents(contextCompactionPercent?: number | null): number[] {
  const base =
    typeof contextCompactionPercent === 'number' && contextCompactionPercent > 0
      ? contextCompactionPercent
      : CONTEXT_REMINDER_PERCENT
  return CONTEXT_REMINDER_RATIOS.map((ratio) => base * ratio)
}

/** 本压缩周期的提醒进度。 */
export interface ContextReminderCycleState {
  /** 本周期已经越过的锚定阈值个数。 */
  passedThresholds: number
  /** 上一次提醒时的用量百分比；本周期还没提醒过为 null。 */
  lastPercent: number | null
}

export interface ContextReminderDecision extends ContextReminderCycleState {
  remind: boolean
}

/**
 * 这一刻是否应当提醒，以及提醒后的周期状态。
 *
 * - 依次越过锚定阈值（压缩阈值的 60%、80%）各提醒一次；一次 turn 跨过多个只提醒一次。
 * - 两次之后，每再涨 20 个百分点提醒一次（给没有压缩能力的 runtime 兜底）。
 * - 比上次提醒回落 10 个百分点以上视为新周期，重新从第一个阈值开始。
 */
export function decideContextReminder(
  percent: number,
  state: ContextReminderCycleState,
  thresholds: readonly number[],
): ContextReminderDecision {
  if (!Number.isFinite(percent)) return { ...state, remind: false }

  // 大幅回落（典型是压缩/裁剪）后按当前用量重新起算；小波动不重置，避免同一段对话重复提醒。
  const dropped =
    state.lastPercent !== null && percent < state.lastPercent - CONTEXT_REMINDER_RESET_DROP_PERCENT
  const passedThresholds = dropped ? 0 : state.passedThresholds
  const lastPercent = dropped ? null : state.lastPercent

  const nextThreshold = thresholds[passedThresholds]
  if (nextThreshold !== undefined && percent >= nextThreshold) {
    let passed = passedThresholds
    while (passed < thresholds.length && percent >= thresholds[passed]!) passed += 1
    return { remind: true, passedThresholds: passed, lastPercent: percent }
  }

  if (
    passedThresholds >= thresholds.length &&
    lastPercent !== null &&
    percent - lastPercent >= CONTEXT_REMINDER_STEP_PERCENT
  ) {
    return { remind: true, passedThresholds, lastPercent: percent }
  }
  return { remind: false, passedThresholds, lastPercent }
}
