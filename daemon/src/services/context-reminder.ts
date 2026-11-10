/**
 * 上下文用量提醒（task 44793）。
 *
 * 只在 turn 终态判定：首次达到 50% 提醒一次，之后每再涨 20 个百分点提醒一次。
 * 文案由负责人定稿，逐字使用；这里不含任何用量数字——数字由 Agent 自己用
 * `beecodeai session context-usage` 查。
 */
export const CONTEXT_REMINDER_PERCENT = 50
export const CONTEXT_REMINDER_STEP_PERCENT = 20

export const CONTEXT_RESET_REMINDER =
  '系统提示：如果你感到疲惫/思绪混乱/上下文太长/难以继续工作，需要重置时先发一条简短交接评论，再执行 beecodeai session reset 重置会话，结束本轮后生效。无需重置则忽略本提示。'

/**
 * 这一刻是否应当提醒。
 * @param percent 当前上下文用量百分比
 * @param lastPercent 上一次提醒时的百分比；从未提醒过传 null
 */
export function shouldRemindContextUsage(percent: number, lastPercent: number | null): boolean {
  if (!Number.isFinite(percent) || percent < CONTEXT_REMINDER_PERCENT) return false
  if (lastPercent === null) return true
  return percent - lastPercent >= CONTEXT_REMINDER_STEP_PERCENT
}
