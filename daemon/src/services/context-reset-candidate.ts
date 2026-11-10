/**
 * turn 终态：执行已登记的重置，或按用量提醒（task 44793）。
 *
 * 与 briefing-due 同款：判定抽成模块，composition 只负责注入 registry 与真正的重置调用。
 */
import type { RuntimeContextUsageResult } from '../runtime/interface'
import { CONTEXT_RESET_REMINDER, shouldRemindContextUsage } from './context-reminder'

export interface ContextResetCandidateDeps {
  registry: {
    get(
      sessionId: number,
    ): { session: { getContextUsage?(): Promise<RuntimeContextUsageResult> } } | undefined
    isResetRequested(sessionId: number): boolean
    clearResetRequested(sessionId: number): void
    enqueueSessionNotice(sessionId: number, text: string): void
  }
  /** 执行重置：composition 注入，内部请求 Server（结束旧会话 + 建新会话 + 唤醒）。 */
  reset(sessionId: number): Promise<void> | void
}

export interface ContextResetCandidate {
  handle(sessionId: number, outcome: 'completed' | 'turn-error'): void
  /** 会话关闭时清理该会话的提醒记录。 */
  forget(sessionId: number): void
}

export function createContextResetCandidateHandler(
  deps: ContextResetCandidateDeps,
): ContextResetCandidate {
  const lastReminderPercent = new Map<number, number>()

  return {
    forget(sessionId) {
      lastReminderPercent.delete(sessionId)
    },

    handle(sessionId, outcome) {
      const entry = deps.registry.get(sessionId)
      if (!entry) return

      // 重置优先：Agent 已经明确要求，无论这一轮正常结束还是出错都执行。
      if (deps.registry.isResetRequested(sessionId)) {
        deps.registry.clearResetRequested(sessionId)
        void Promise.resolve()
          .then(() => deps.reset(sessionId))
          .catch((error) => console.error('[context-reset] request failed', error))
        return
      }

      // 提醒只在正常结束的 turn 进行；出错的那一轮不打扰。
      if (outcome !== 'completed') return
      void (async () => {
        const usage = await entry.session.getContextUsage?.()
        if (usage?.status !== 'available') return
        const percent = usage.usage.percentage
        const last = lastReminderPercent.get(sessionId) ?? null
        if (!shouldRemindContextUsage(percent, last)) return
        lastReminderPercent.set(sessionId, percent)
        deps.registry.enqueueSessionNotice(sessionId, CONTEXT_RESET_REMINDER)
      })().catch((error) => console.error('[context-reminder] failed', error))
    },
  }
}
