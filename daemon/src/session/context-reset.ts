/**
 * 上下文重置（task 43979）
 *
 * Agent 判断上下文过长时执行 `beecodeai session reset`，登记「本轮结束后重置」；
 * 本 turn 正常或异常结束后，daemon 请求 Server 结束旧 Session 并强制新建 Session
 *（用确定性的任务上下文重建）。
 */

/**
 * 新会话首屏重载任务事件的 token 预算（与 admission coordinator 同一来源）。
 *
 * 目标是让会话总上下文尽量不超过 300K：固定开销实测约 78K（78,449），装载 32K 后起跑约 110K，
 * 给当前工作留出约 190K。超预算的历史按重要度裁剪，用户评论始终保留。
 */
export const CONTEXT_RELOAD_TOKEN_BUDGET = 32_000

/** daemon 请求 Server 重置的结果（§5.7 API 合同）。 */
export type ContextResetOutcome =
  | { kind: 'reset' }
  | { kind: 'already_ended' }
  /** task 已关 / agent 已停用 / session 已是他人结束的终态：不是错误，交给生命周期收尾。 */
  | { kind: 'not_applicable' }
  /** 有界重试耗尽（或不可重试错误）：调用方记录失败。 */
  | { kind: 'failed'; reason: string }
