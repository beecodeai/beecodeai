/**
 * turn 终态后的回复提醒判定：先追平本会话事件流，再决定是否入队提醒。
 */

import { buildReplyReminder, clearReplyReminderPending } from '../services/reply-reminder'
import type { SessionRegistry } from '../session/registry'
import type { CatchUpOutcome } from './event-admission-coordinator'

export function createReplyReminderCandidateHandler(options: {
  registry: Pick<SessionRegistry, 'get'>
  catchUp: (sessionId: number, deadlineMs: number) => Promise<CatchUpOutcome>
  deadlineMs: number
}): (sessionId: number) => void {
  return (sessionId) => {
    const entry = options.registry.get(sessionId)
    if (!entry || entry.turnQueue.isClosed()) return
    const batchesDrained = entry.batchesDrained
    void options
      .catchUp(sessionId, options.deadlineMs)
      .then((outcome) => {
        if (outcome !== 'ok') {
          console.info(
            JSON.stringify({
              component: 'reply-reminder',
              kind: 'skipped',
              sessionId,
              reason: outcome,
            }),
          )
          return
        }
        // 以下检查与入队必须是同一段同步代码，中间不能有 await。
        if (entry.turnQueue.isClosed() || !entry.turnQueue.isEmpty()) return
        if (entry.batchesDrained !== batchesDrained) return
        const reminder = buildReplyReminder(entry)
        if (!reminder) return
        try {
          entry.turnQueue.push({
            kind: 'synthetic-prompt',
            text: reminder,
            source: 'reply-reminder',
          })
          // 这一批已经提醒过；之后新到的事件才形成下一次提醒。
          clearReplyReminderPending(entry)
        } catch {
          // turnQueue 与 close 竞争；提醒是 best-effort。
        }
      })
      .catch((error) => {
        console.error('[reply-reminder] catch-up failed', error)
      })
  }
}
