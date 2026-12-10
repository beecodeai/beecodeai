/**
 * SessionWaits — 会话内的等待与计数
 *
 * 三条同步链：输入的消费回执（InputConsumed）、turn 终态（TurnEnded）、turn 起始水位。
 * 这些状态只服务 prompt driver 与投影事实之间的同步，与 entry 表、buffer、运行时句柄无关，
 * 因此单独成一个协作对象；会话是否仍存活由构造时传入的 isLive 判定。
 */

/**
 * 一条输入的消费等待结果：
 * - `consumed`：runtime 在受理/取队点产出了 `InputConsumed`，可以提交 durable 水位；
 * - `unavailable`：会话在回执前已不可用（close/dead）——不得据此提交，恢复后重投。
 *
 * 没有时间上界：回执只在确定性事实处 settle（受理回执 / 会话不可用）。
 */
export type InputConsumptionOutcome = 'consumed' | 'unavailable'

type InputConsumptionWaiter = (outcome: InputConsumptionOutcome) => void

export class SessionWaits {
  /**
   * 会话内已消费的输入 id 集合，以及等待某条输入回执的 waiter。
   * 由 `InputConsumed` 事实（sink/projector）驱动；worker 与进程内两条路径共用。
   */
  private readonly inputConsumedIds = new Map<number, Set<string>>()
  private readonly inputConsumedWaiters = new Map<
    number,
    Map<string, Set<InputConsumptionWaiter>>
  >()
  /** 会话内已发生的 `TurnEnded` 事实数（单调，按 sessionId）。 */
  private readonly turnSettledCounts = new Map<number, number>()
  /** 当前 turn 的起始水位：本轮首条输入对应的事件 id；turn 中途注入的事件都大于它。 */
  private readonly turnBaselines = new Map<number, number>()
  private readonly turnSettledWaiters = new Map<
    number,
    Set<{ observed: number; resolve: () => void }>
  >()

  constructor(private readonly isLive: (sessionId: number) => boolean) {}

  turnSettledCount(sessionId: number): number {
    return this.turnSettledCounts.get(sessionId) ?? 0
  }

  /** 记录当前 turn 的起始水位（本轮首条输入的事件 id）。由 prompt driver 在新 turn 首条输入时调用。 */
  recordTurnBaseline(sessionId: number, eventId: number): void {
    this.turnBaselines.set(sessionId, eventId)
  }

  /** 当前 turn 起始水位；尚未开始 turn 时返回 undefined。 */
  turnBaseline(sessionId: number): number | undefined {
    return this.turnBaselines.get(sessionId)
  }

  clearTurnBaseline(sessionId: number): void {
    this.turnBaselines.delete(sessionId)
  }

  /**
   * 等待某条输入（`inputId`）的消费回执。
   *
   * 只在确定性事实处 settle：`consumed`（runtime 产 `InputConsumed`）或
   * `unavailable`（会话在回执前 close/dead，调用方**不得**据此提交水位，恢复后重投）。
   * 不设时间上界——超时无法判断 runtime 是否健康，且会误杀合法的长 turn。
   */
  waitForInputConsumed(sessionId: number, inputId: string): Promise<InputConsumptionOutcome> {
    if (this.inputConsumedIds.get(sessionId)?.has(inputId)) return Promise.resolve('consumed')
    if (!this.isLive(sessionId)) return Promise.resolve('unavailable')
    return new Promise<InputConsumptionOutcome>((resolve) => {
      let settled = false
      const byInput = this.inputConsumedWaiters.get(sessionId) ?? new Map()
      const waiters = byInput.get(inputId) ?? new Set<InputConsumptionWaiter>()
      const settle = (outcome: InputConsumptionOutcome) => {
        if (settled) return
        settled = true
        waiters.delete(settle)
        if (waiters.size === 0) byInput.delete(inputId)
        if (byInput.size === 0) this.inputConsumedWaiters.delete(sessionId)
        resolve(outcome)
      }
      waiters.add(settle)
      byInput.set(inputId, waiters)
      this.inputConsumedWaiters.set(sessionId, byInput)
    })
  }

  /** 释放一个不再需要的 input 回执 waiter（例如 prompt 被 dropped/failed）。 */
  abandonInputConsumed(sessionId: number, inputId: string): void {
    const waiters = this.inputConsumedWaiters.get(sessionId)?.get(inputId)
    if (!waiters) return
    for (const settle of [...waiters]) settle('unavailable')
  }

  /** 等待该 session 的下一轮 turn 终态（相对 `observed` 计数）；会话不可用时立即返回。 */
  waitForTurnSettled(sessionId: number, observed: number): Promise<void> {
    if (this.turnSettledCount(sessionId) > observed) return Promise.resolve()
    if (!this.isLive(sessionId)) return Promise.resolve()
    return new Promise<void>((resolve) => {
      const waiters = this.turnSettledWaiters.get(sessionId) ?? new Set()
      waiters.add({ observed, resolve })
      this.turnSettledWaiters.set(sessionId, waiters)
    })
  }

  recordInputConsumed(sessionId: number, inputId: string): void {
    const consumed = this.inputConsumedIds.get(sessionId) ?? new Set<string>()
    consumed.add(inputId)
    this.inputConsumedIds.set(sessionId, consumed)
    const waiters = this.inputConsumedWaiters.get(sessionId)?.get(inputId)
    if (!waiters) return
    for (const settle of [...waiters]) settle('consumed')
  }

  recordTurnSettled(sessionId: number): void {
    this.turnSettledCounts.set(sessionId, this.turnSettledCount(sessionId) + 1)
    const waiters = this.turnSettledWaiters.get(sessionId)
    if (!waiters) return
    this.turnSettledWaiters.delete(sessionId)
    for (const waiter of waiters) waiter.resolve()
  }

  /** 会话不可用时释放全部等待者；input 回执用 `unavailable` 明确「未被消费」。 */
  releaseTurnWaiters(sessionId: number): void {
    const consumed = this.inputConsumedWaiters.get(sessionId)
    if (consumed) {
      for (const waiters of consumed.values()) {
        for (const settle of [...waiters]) settle('unavailable')
      }
      this.inputConsumedWaiters.delete(sessionId)
    }
    const settled = this.turnSettledWaiters.get(sessionId)
    if (settled) {
      this.turnSettledWaiters.delete(sessionId)
      for (const waiter of settled) waiter.resolve()
    }
  }
}
