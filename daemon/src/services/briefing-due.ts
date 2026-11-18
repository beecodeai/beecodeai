import type { SessionRegistry } from '../session/registry'
import { ServerRequestError } from '../session-manager/server-client'
import type { BriefingDueResponse } from '../session-manager/server-client-contract'
import { type BriefingReminderKey, buildBriefingReminder } from './briefing-due-reminder'

/**
 * turn 终态 / 最后一个后台子代理结束后的收口检查（task 44295）。
 *
 * 与回复提醒独立：两者各自入队、各自记状态；同一次停顿可能同时收到两条提醒，
 * 由 driver 合并成一条 prompt。这里只做本地竞态检查，判定全部在 Server。
 */
export function createBriefingDueCandidateHandler(options: {
  registry: Pick<SessionRegistry, 'get'>
  briefingDue: (sessionId: number) => Promise<BriefingDueResponse>
}): (sessionId: number) => void {
  return (sessionId) => {
    const entry = options.registry.get(sessionId)
    if (!entry || entry.turnQueue.isClosed()) return
    if (entry.turnActive || entry.subagentActive || entry.jobActive) return
    if (!entry.turnQueue.isEmpty()) return
    const batchesDrained = entry.batchesDrained
    void options
      .briefingDue(sessionId)
      .then((result) => {
        if (!result.due) return
        // 以下检查与入队必须是同一段同步代码，中间不能有 await。
        if (entry.turnQueue.isClosed() || entry.turnActive || entry.subagentActive) return
        if (!entry.turnQueue.isEmpty()) return
        if (entry.batchesDrained !== batchesDrained) return
        const anchor = result.briefingEventId ?? result.humanEventId
        const last = entry.briefingReminder
        if (last?.state === result.state && last.eventId === anchor) return
        const text = buildBriefingReminder(entry.taskId, result)
        if (text === null) return
        const key: BriefingReminderKey = { state: result.state, eventId: anchor }
        try {
          entry.turnQueue.push({ kind: 'synthetic-prompt', text, source: 'briefing-due' })
          // 推送成功才写情况键；失败留给下一次停顿重试。
          entry.briefingReminder = key
          console.info(
            JSON.stringify({
              component: 'briefing-due',
              kind: 'reminded',
              sessionId,
              taskId: entry.taskId,
              state: result.state,
            }),
          )
        } catch {
          // turnQueue 与 close 竞争；提醒是 best-effort。
        }
      })
      .catch((error) => {
        // Server 回滚到没有该 RPC 的版本：跳过，不刷错误日志。
        if (error instanceof ServerRequestError && error.code === 'MethodNotFound') return
        console.error('[briefing-due] check failed', error)
      })
  }
}
