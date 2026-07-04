/**
 * Session 失败清理 — markSessionFailed
 */

import { getDatabase } from '../db/database'
import { closeSession, getSession } from '../db/sessions'
import { broadcastSessionUpdated } from '../handlers/broadcast'
import { handleTaskEvent } from '../handlers/task-event'
import { SessionRowSchema } from '../schemas/wire-outbound/sessions'
import { getRegistry } from '../session/registry-instance'
import { toSessionRowOut } from './session-status'

export function markSessionFailed(sessionId: string, errorMessage: string): void {
  try {
    const db = getDatabase()
    const session = getSession(db, sessionId)
    const taskId = session?.task_id

    const updated = closeSession(db, sessionId)
    if (updated) {
      try {
        broadcastSessionUpdated(toSessionRowOut(getRegistry(), updated))
      } catch {
        broadcastSessionUpdated(SessionRowSchema.parse({ ...updated, status: 'failed' }))
      }
    }

    if (taskId) {
      try {
        void handleTaskEvent({
          id: 0,
          task_id: taskId,
          type: 'comment',
          author_id: null,
          author_type: 'system',
          author_task_id: null,
          created_at: Date.now(),
          content: `❌ Agent session 启动失败：${errorMessage}`,
        }).catch(() => {
          /* best-effort */
        })
      } catch {
        /* best-effort */
      }
    }

    try {
      void getRegistry()
        .close(sessionId)
        .catch(() => {
          /* best-effort */
        })
    } catch {
      /* registry 未初始化 */
    }
  } catch (e) {
    console.error(`[session-lifecycle] Failed to mark session ${sessionId} as failed:`, e)
  }
}
