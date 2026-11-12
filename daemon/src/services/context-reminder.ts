/**
 * 上下文用量提醒（task 44793 / 44855）。
 *
 * 阈值优先锚定 Agent 的压缩阈值（DSH）：取压缩阈值的 80%；没有配置时回退 50%。
 * 只在 turn 终态判定：首次达到阈值提醒一次，之后每再涨 20 个百分点提醒一次。
 * 文案由负责人定稿，逐字使用；这里不含任何用量数字——数字由 Agent 自己用
 * `beecodeai session context-usage` 查。
 */
export const CONTEXT_REMINDER_PERCENT = 50
export const CONTEXT_REMINDER_STEP_PERCENT = 20
export const CONTEXT_REMINDER_RATIO = 0.8

/** 上下文大幅回落（压缩/裁剪）超过这个百分点时，清掉“上次提醒用量”基线。 */
export const CONTEXT_REMINDER_RESET_DROP_PERCENT = 10

export const CONTEXT_RESET_REMINDER =
  '系统提示：如果你感到疲惫/思绪混乱/上下文太长/难以继续工作，需要重置时先发一条简短交接评论，再执行 beecodeai session reset 重置会话，结束本轮后生效。无需重置则忽略本提示。'

/** 提醒阈值：优先锚定 Agent 压缩阈值的 80%；没有配置时回退 50%。 */
export function resolveContextReminderPercent(contextCompactionPercent?: number | null): number {
  return typeof contextCompactionPercent === 'number' && contextCompactionPercent > 0
    ? contextCompactionPercent * CONTEXT_REMINDER_RATIO
    : CONTEXT_REMINDER_PERCENT
}

/**
 * 这一刻是否应当提醒。
 * @param percent 当前上下文用量百分比
 * @param lastPercent 上一次提醒时的百分比；从未提醒过传 null
 * @param thresholdPercent 提醒阈值；默认 50%，DSH 传压缩阈值的 80%
 */
export function shouldRemindContextUsage(
  percent: number,
  lastPercent: number | null,
  thresholdPercent = CONTEXT_REMINDER_PERCENT,
): boolean {
  if (!Number.isFinite(percent) || percent < thresholdPercent) return false
  if (lastPercent === null) return true
  return percent - lastPercent >= CONTEXT_REMINDER_STEP_PERCENT
}
