/**
 * session/idle-timer — 会话空闲超时管理
 *
 * 封装 idle TTL 定时器的调度与清理逻辑，供 SessionRegistry 委托使用。
 * 当 session 超过 idleTimeoutMs 没有活跃事件时自动触发 onIdle 回调。
 */

export class IdleTimerManager {
  private readonly timers = new Map<string, ReturnType<typeof setTimeout>>()
  private readonly timeoutMs: number

  /**
   * @param timeoutMs 空闲超时毫秒数；<=0 表示禁用 idle TTL
   */
  constructor(timeoutMs: number) {
    this.timeoutMs = timeoutMs
  }

  /** 重置 sessionId 的空闲定时器 */
  schedule(sessionId: string, onIdle: () => void): void {
    if (this.timeoutMs <= 0) return
    this.cancel(sessionId)
    const timer = setTimeout(() => {
      this.timers.delete(sessionId)
      onIdle()
    }, this.timeoutMs)
    this.timers.set(sessionId, timer)
  }

  /** 取消 sessionId 的空闲定时器 */
  cancel(sessionId: string): void {
    const t = this.timers.get(sessionId)
    if (t) {
      clearTimeout(t)
      this.timers.delete(sessionId)
    }
  }
}
