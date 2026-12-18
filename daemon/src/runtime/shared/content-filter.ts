/**
 * 内容安全拦截（content filter）共享知识 —— MiMo V1 与 OpenCode v2 共用。
 *
 * 上游把一次模型请求判为内容安全时返回 HTTP 200 + finish_reason=content-filter；
 * 两个 runtime 的适配器在错误层识别到后，按「每 turn 最多自动继续一次」在同一 turn 内
 * 发一条中性「继续」提示，不判死会话、不重复已完成的工作。
 *
 * 本模块只放协议无关的「知识」：
 * - 续跑提示常量（MiMo/OpenCode 共用同一句，通知里也引用它，避免漂移）；
 * - 每 turn 一次的恢复状态（含「同一尝试只处理一次」的去重）；
 * - MiMo V1 协议的错误识别。
 */

/** 续跑提示：中性、不重放用户原话、不重复已完成工作。 */
export const CONTENT_FILTER_CONTINUATION_PROMPT =
  '请基于已有上下文从中断处继续完成当前任务；不要重复已经完成的步骤，也不要重新开始。'

/**
 * 每 turn 一次的内容拦截恢复状态。
 *
 * 生命周期：
 * - 新建 turn 时（基类在 launchTurn 之前、非 steer 分支）调用 resetTurn()；
 * - 识别到内容拦截后：shouldContinue() 为 true 则 markContinued() + markStaleIdlePending()
 *   并在同一 turn 内发出「继续」；
 * - 失败尝试会紧跟一条收尾 idle（session.idle），consumeStaleIdle() 在 idle 分支的
 *   status 判断之前吞掉它；
 * - 出现真实模型产出后 clearPending()，避免吞掉后续正常 idle。
 *
 * 同一尝试去重：一次拦截可能同时经 message.updated（带 error/finish）与 session.error
 * 两条通道到达，顺序可能是 error→idle 或 idle→error。observeMessage() 用 message id
 * 界定「新尝试」，markConsumed() 标记该尝试的拦截已处理，isConsumed() 让适配器忽略
 * 同一尝试的第二条信号——保证一次拦截只 continue/exhausted 一次。
 */
export class ContentFilterRecovery {
  private continued = false
  private staleIdlePending = false
  private consumed = false
  private lastMessageId: string | null = null

  /** turn 开始时重置（只在新建 turn 分支调用，steer 不重置）。 */
  resetTurn(): void {
    this.continued = false
    this.staleIdlePending = false
    this.consumed = false
    this.lastMessageId = null
  }

  /**
   * 记录一条 message.updated：同 id 的重复更新不算新尝试（不改 consumed），
   * 新 id（或首个 id）视为新尝试并清除 consumed。返回该消息是否报告内容拦截。
   */
  observeMessage(messageId: string | null, isContentFilter: boolean): boolean {
    if (messageId !== null && messageId !== this.lastMessageId) {
      this.lastMessageId = messageId
      this.consumed = false
    }
    return isContentFilter
  }

  /** 本 turn 是否还应自动继续（第一次拦截）。 */
  shouldContinue(): boolean {
    return !this.continued
  }

  /** 置「已继续」。 */
  markContinued(): void {
    this.continued = true
  }

  /** 置「待吞的收尾 idle」（仅在 error 触发、idle 尚未到达时调用）。 */
  markStaleIdlePending(): void {
    this.staleIdlePending = true
  }

  /** 出现真实模型产出后调用，清掉待吞标志并允许处理下一次拦截。 */
  clearPending(): void {
    this.staleIdlePending = false
    this.consumed = false
  }

  /**
   * 已继续又称口（本轮结束）时调用：只清待吞 idle，**保留 consumed**。
   * 否则同一次尝试迟到的信号会被 isConsumed() 放行、二次产出终态。
   */
  clearStaleIdle(): void {
    this.staleIdlePending = false
  }

  /** 该尝试的拦截已处理，忽略其第二条到达信号。 */
  markConsumed(): void {
    this.consumed = true
  }

  /** 该尝试的拦截是否已处理。 */
  isConsumed(): boolean {
    return this.consumed
  }

  /** idle 分支顶部调用；true = 这是失败尝试的陈旧 idle，应忽略。 */
  consumeStaleIdle(): boolean {
    if (!this.staleIdlePending) return false
    this.staleIdlePending = false
    // 陈旧 idle 是这次尝试的最后一条信号：允许处理下一次拦截。
    this.consumed = false
    return true
  }
}

/** MiMo V1（mimocode）协议的内容拦截错误识别；OpenCode v2 用 opencode-v2-converter 自己的识别。 */
export function isOpenCodeContentFilterError(raw: unknown): boolean {
  return (
    raw !== null &&
    typeof raw === 'object' &&
    (raw as { name?: unknown }).name === 'ContentFilterError'
  )
}

/** 从 message.updated 的 info 读取错误对象。 */
export function readEventError(info: unknown): unknown {
  return info !== null && typeof info === 'object' ? (info as { error?: unknown }).error : undefined
}

/** 从 message.updated 的 info 读取消息 id（用于界定「新尝试」）。 */
export function readMessageId(info: unknown): string | null {
  return info !== null &&
    typeof info === 'object' &&
    typeof (info as { id?: unknown }).id === 'string'
    ? (info as { id: string }).id
    : null
}

/** 从 message.updated 的 info 读取 finish（content-filter 也是拦截信号）。 */
export function readFinish(info: unknown): string | null {
  return info !== null &&
    typeof info === 'object' &&
    typeof (info as { finish?: unknown }).finish === 'string'
    ? (info as { finish: string }).finish
    : null
}

/** 该 info 是否报告内容拦截（error.name 或 finish）。 */
export function isContentFilterInfo(info: unknown): boolean {
  return isOpenCodeContentFilterError(readEventError(info)) || readFinish(info) === 'content-filter'
}
