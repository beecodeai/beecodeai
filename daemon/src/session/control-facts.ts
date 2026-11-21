/**
 * control-facts — 生命周期控制事实的唯一名字与 turn 编号。
 *
 * 命名规则（任务 43414）：**一个概念一个字符串，字符串与 TS 类型名逐字一致（Pascal）**。
 * 同一个字符串同时用作：control_fact 的 `type`、normalized 行的 `contentType`、wire 事件名。
 */

export const TURN_STARTED = 'TurnStarted' as const
export const TURN_ENDED = 'TurnEnded' as const
export const SESSION_TERMINATED = 'SessionTerminated' as const
/** 按输入的消费回执（durable control fact）。 */
export const INPUT_CONSUMED = 'InputConsumed' as const
/**
 * 会话是否有活跃后台子代理（durable control fact，内部状态信号）。
 * 只在 0 → >0 / >0 → 0 跃迁时各产一条；不投影给客户端，用于在回合结束后
 * 进入 / 退出 background_running。
 */
export const SUBAGENT_ACTIVITY_CHANGED = 'SubagentActivityChanged' as const
/**
 * 会话是否有活跃的后台命令（DSH job；durable control fact，内部状态信号）。
 * 只在 0 → >0 / >0 → 0 跃迁时各产一条；不投影给客户端，用于在回合结束后
 * 进入 / 退出 background_running。
 */
export const JOB_ACTIVITY_CHANGED = 'JobActivityChanged' as const
/**
 * 适配器 → 框架的续跑信号（transient）。**不落库为独立事实**：其 durable 表示是
 * `TurnEnded.continuationPrompt`（一个语义只留一条事实）。
 */
export const CONTINUATION_REQUESTED = 'ContinuationRequested' as const

/** normalized 行里承载生命周期终态的 contentType（与事实 type 同串）。 */
export const LIFECYCLE_CONTENT_TYPE = SESSION_TERMINATED

/** 每个 Message Store 会话内部单调递增的 turn 编号（每代 worker 从 1 开始）。 */
export class TurnIdAllocator {
  private next = 1

  allocate(): number {
    return this.next++
  }
}
