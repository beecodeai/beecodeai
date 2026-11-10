/**
 * 上下文重置（task 43979）
 *
 * 同一个 Session 被引擎自动压缩会把原始上下文换成模型摘要，反复压缩会让会话质量退化。
 * 当本 Session 成功压缩次数达到 CONTEXT_RESET_THRESHOLD 时，daemon 在**下一个 turn 启动前**
 * 停止持有该 turn，请求 Server 结束旧 Session 并强制新建 Session（用确定性的任务上下文重建）。
 *
 * 阈值刻意只放在 daemon 端（单一来源，不通过 Server 下发、不读环境变量）；
 * 改动此值需要发版/重启 daemon。
 */
export const CONTEXT_RESET_THRESHOLD = 2

/** 自动重置开关的环境变量名（值必须为 '1'）。 */
export const AUTOMATIC_CONTEXT_RESET_ENV = 'BEECODEAI_AUTOMATIC_CONTEXT_RESET'

/**
 * 旧的「压缩 N 次后自动强制重置」是否启用。
 *
 * Agent 现在能自己判断并主动重置（beecodeai session reset），这条自动路径**默认关闭**：
 * 否则它会在 Agent 不知情时把会话换掉，与「由 Agent 决定」冲突。
 * 阈值仍是源码常量；这里只留一个显式开关，便于按机器临时恢复旧行为。
 */
export function isAutomaticContextResetEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env[AUTOMATIC_CONTEXT_RESET_ENV] === '1'
}

/** 新会话首屏重载任务事件的 token 预算（与 admission coordinator 同一来源）。 */
export const CONTEXT_RELOAD_TOKEN_BUDGET = 64_000

/** daemon 请求 Server 重置的结果（§5.7 API 合同）。 */
export type ContextResetOutcome =
  | { kind: 'reset' }
  | { kind: 'already_ended' }
  /** task 已关 / agent 已停用 / session 已是他人结束的终态：不是错误，交给生命周期收尾。 */
  | { kind: 'not_applicable' }
  /** 有界重试耗尽（或不可重试错误）：driver 据此 markSessionFailed。 */
  | { kind: 'failed'; reason: string }
