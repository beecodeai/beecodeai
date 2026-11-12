/**
 * turn 终态：执行已登记的重置，或按用量提醒；本周期漏发主提醒时用成功压缩兜底（task 44793 / 44855）。
 *
 * 提醒阈值锚定 Agent 压缩阈值的 80%；成功压缩后清空基线，本周期没发过主提醒则补一条兜底。
 * 与 briefing-due 同款：判定抽成模块，composition 只负责注入 registry 与真正的重置调用。
 */
import type { RuntimeContextUsageResult } from '../runtime/interface'
import {
  CONTEXT_REMINDER_RESET_DROP_PERCENT,
  CONTEXT_RESET_REMINDER,
  resolveContextReminderPercent,
  shouldRemindContextUsage,
} from './context-reminder'

export interface ContextResetCandidateDeps {
  registry: {
    get(sessionId: number):
      | {
          session: { getContextUsage?(): Promise<RuntimeContextUsageResult> }
          contextCompactionPercent?: number
        }
      | undefined
    isResetRequested(sessionId: number): boolean
    clearResetRequested(sessionId: number): void
    enqueueSessionNotice(sessionId: number, text: string): void
    compactionCount(sessionId: number): number
  }
  /** 执行重置：composition 注入，内部请求 Server（结束旧会话 + 建新会话 + 唤醒）。 */
  reset(sessionId: number): Promise<void> | void
}

export interface ContextResetCandidate {
  handle(sessionId: number, outcome: 'completed' | 'turn-error'): void
  /** 会话关闭时清理该会话的提醒记录。 */
  forget(sessionId: number): void
}

interface ReminderCycle {
  compactionCount: number
  preReminded: boolean
  lastPercent: number | null
}

export function createContextResetCandidateHandler(
  deps: ContextResetCandidateDeps,
): ContextResetCandidate {
  const cycles = new Map<number, ReminderCycle>()

  return {
    forget(sessionId) {
      cycles.delete(sessionId)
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

      // 第一次看到 session 时用当前压缩次数初始化，只观察之后的增量，
      // 避免 daemon 重启/会话重开为历史压缩补发兜底（task 44855）。
      const state = cycles.get(sessionId) ?? {
        compactionCount: deps.registry.compactionCount(sessionId),
        preReminded: false,
        lastPercent: null,
      }
      cycles.set(sessionId, state)

      void (async () => {
        const usage = await entry.session.getContextUsage?.()
        const percent = usage?.status === 'available' ? usage.usage.percentage : null

        // 成功压缩 = 本周期结束。清空基线（真正的重置），并在本周期没有发过
        // 主提醒时补一条兜底。
        const compactionCount = deps.registry.compactionCount(sessionId)
        if (compactionCount > state.compactionCount) {
          const preReminded = state.preReminded
          state.compactionCount = compactionCount
          state.preReminded = false
          state.lastPercent = null
          if (!preReminded) {
            deps.registry.enqueueSessionNotice(sessionId, CONTEXT_RESET_REMINDER)
          }
          return
        }

        if (percent === null) return
        const threshold = resolveContextReminderPercent(entry.contextCompactionPercent)
        const previous = state.lastPercent
        // 大幅回落（典型是压缩/裁剪）后清掉基线，下一轮涨回阈值时重新提醒；
        // 小波动不重置，避免同一段对话重复提醒。
        const dropped =
          previous !== null && percent < previous - CONTEXT_REMINDER_RESET_DROP_PERCENT
        const last = dropped ? null : previous
        if (dropped) state.lastPercent = null
        if (!shouldRemindContextUsage(percent, last, threshold)) return
        state.preReminded = true
        state.lastPercent = percent
        deps.registry.enqueueSessionNotice(sessionId, CONTEXT_RESET_REMINDER)
      })().catch((error) => console.error('[context-reminder] failed', error))
    },
  }
}
