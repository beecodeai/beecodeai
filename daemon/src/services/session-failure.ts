/**
 * Session 失败清理 — markSessionFailed
 *
 * 提供 markSessionFailed 用于 session 失败处理：
 * 写 task comment + 关闭 DB + 清理 registry + 广播。
 */

import { getAgent } from '../db/agents'
import { getDatabase } from '../db/database'
import { closeSession, getSession } from '../db/sessions'
import { broadcastSessionUpdated } from '../handlers/broadcast'
import { handleTaskEvent } from '../handlers/task-event'
import { SessionRowSchema } from '../schemas/wire-outbound/sessions'
import { getRegistry } from '../session/registry-instance'
import { toSessionRowOut } from './session-status'

/**
 * 标记 session 为 failed（写 task comment + 关闭 DB + 清理 registry + 广播）。
 *
 * 先读 session 获取 task_id，再关闭并写 system comment，
 * 确保错误信息在任务时间线中对用户可见。
 */
export function markSessionFailed(sessionId: string, errorMessage: string): void {
  try {
    const db = getDatabase()

    // 先读取 session 信息（关闭前，确保拿到 task_id）
    const session = getSession(db, sessionId)
    const taskId = session?.task_id

    // 关闭数据库记录
    const updated = closeSession(db, sessionId)
    if (updated) {
      try {
        broadcastSessionUpdated(toSessionRowOut(getRegistry(), updated))
      } catch {
        // registry 未初始化，用简单格式广播
        broadcastSessionUpdated(SessionRowSchema.parse({ ...updated, status: 'failed' }))
      }
    }

    // 写 system comment 到任务时间线
    if (taskId) {
      try {
        // 查询 Agent 获取 provider_id，补充错误上下文
        const agent = session ? getAgent(db, session.agent_id) : undefined
        const providerId = agent?.provider_id || 'unknown'

        void handleTaskEvent(
          {
            id: 0,
            task_id: taskId,
            type: 'comment',
            author_id: null,
            author_type: 'system',
            author_task_id: null,
            created_at: Date.now(),
            content: `❌ Agent session 启动失败 (Agent: ${session.agent_id}, Provider: ${providerId})：${errorMessage}`,
          },
          { skipReopen: true },
        ).catch(() => {
          // best-effort, 不阻塞 session 清理
        })
      } catch {
        // best-effort
      }
    }

    // 清理 registry 中的占位 entry
    try {
      void getRegistry()
        .close(sessionId)
        .catch(() => {
          // ignore close errors
        })
    } catch {
      // registry 未初始化（测试环境），忽略
    }
  } catch (e) {
    console.error(`[session-lifecycle] Failed to mark session ${sessionId} as failed:`, e)
  }
}
