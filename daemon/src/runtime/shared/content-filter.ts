/**
 * 内容安全拦截（content filter）共享知识 —— MiMo / OpenCode 共用。
 *
 * 上游把一次模型请求判为内容安全时返回 HTTP 200 + finish_reason=content_filter；
 * 两个 runtime 的适配器在错误层识别到后，按「每 turn 最多自动继续一次」在同一 turn 内
 * 发一条中性「继续」提示，不判死会话、不重复已完成的工作。
 *
 * 本模块只放协议无关的「知识」：
 * - 续跑提示常量（MiMo/OpenCode 共用同一句，通知里也引用它，避免漂移）；
 * - 每 turn 一次的恢复状态；
 * - OpenCode V1 协议的错误识别。
 */

/** 续跑提示：中性、不重放用户原话、不重复已完成工作。 */
export const CONTENT_FILTER_CONTINUATION_PROMPT =
  '请基于已有上下文从中断处继续完成当前任务；不要重复已经完成的步骤，也不要重新开始。'

/**
 * 每 turn 一次的内容拦截恢复状态。
 *
 * 生命周期：
 * - 新建 turn 时（基类在 launchTurn 之前、非 steer 分支）调用 resetTurn()；
 * - 识别到内容拦截后：shouldContinue() 为 true 则 markContinued() 并发出「继续」；
 * - 失败尝试会紧跟一条收尾 idle，consumeStaleIdle() 在 idle 分支的 status 判断之前吞掉它；
 * - 出现真实模型产出后 clearPending()，避免吞掉后续正常 idle。
 */
export class ContentFilterRecovery {
  private continued = false
  private staleIdlePending = false

  /** turn 开始时重置（只在新建 turn 分支调用，steer 不重置）。 */
  resetTurn(): void {
    this.continued = false
    this.staleIdlePending = false
  }

  /** 本 turn 是否还应自动继续（第一次拦截）。 */
  shouldContinue(): boolean {
    return !this.continued
  }

  /** 置「已继续」，并登记「待吞的收尾 idle」。 */
  markContinued(): void {
    this.continued = true
    this.staleIdlePending = true
  }

  /** 出现真实模型产出后调用，清掉待吞标志。 */
  clearPending(): void {
    this.staleIdlePending = false
  }

  /** idle 分支顶部调用；true = 这是失败尝试的陈旧 idle，应忽略。 */
  consumeStaleIdle(): boolean {
    if (!this.staleIdlePending) return false
    this.staleIdlePending = false
    return true
  }
}

/** OpenCode V1 协议（MiMo / OpenCode 共用）的内容拦截错误识别。 */
export function isOpenCodeContentFilterError(raw: unknown): boolean {
  return (
    raw !== null &&
    typeof raw === 'object' &&
    (raw as { name?: unknown }).name === 'ContentFilterError'
  )
}
