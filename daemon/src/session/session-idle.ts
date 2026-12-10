/**
 * 会话的 idle 计时：刷新活跃时间、按状态与活动标志安排/取消自动关闭。
 *
 * 只有 entry 表、idle 定时器与 close 入口需要，状态仍由 SessionRegistry 持有。
 */

import type { IdleTimerManager } from './idle-timer'
import { hasActiveWork, type SessionEntry } from './types'

export interface SessionIdleDeps {
  readonly entries: Map<number, SessionEntry>
  readonly idleTimers: IdleTimerManager
  now(): number
  close(sessionId: number, details: { closeCause: 'idle_timeout' }): Promise<unknown>
}

export function touch(deps: SessionIdleDeps, sessionId: number): void {
  const entry = deps.entries.get(sessionId)
  if (!entry) return
  entry.lastActiveAt = deps.now()
  scheduleIdleCheck(deps, sessionId)
}

export function scheduleIdleCheck(deps: SessionIdleDeps, sessionId: number): void {
  const entry = deps.entries.get(sessionId)
  if (!entry) return
  if (
    entry.status === 'preparing' ||
    entry.status === 'opening' ||
    entry.status === 'closing' ||
    hasActiveWork(entry)
  ) {
    deps.idleTimers.cancel(sessionId)
    return
  }
  deps.idleTimers.schedule(sessionId, () => {
    const current = deps.entries.get(sessionId)
    if (
      !current ||
      current.status === 'preparing' ||
      current.status === 'opening' ||
      current.status === 'closing' ||
      hasActiveWork(current)
    ) {
      return
    }
    void deps.close(sessionId, { closeCause: 'idle_timeout' }).catch(() => {
      /* best-effort close */
    })
  })
}
