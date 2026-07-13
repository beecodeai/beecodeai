/**
 * Session 失败清理 — markSessionFailed
 *
 * 提供 markSessionFailed 用于 session 失败处理：
 * 写 task comment + 关闭 DB + 清理 registry + 广播。
 * 同时通过 sessionFailedEmitter 向内部订阅者（如自检）通知失败事件。
 */

import { EventEmitter } from 'node:events'
import { join } from 'node:path'
import { getAgent } from '../db/agents'
import { getDatabase } from '../db/database'
import { closeSession, getSession, updateEndedReason } from '../db/sessions'
import { broadcastSessionUpdated } from '../handlers/broadcast'
import { SessionRowSchema } from '../schemas/wire-outbound/sessions'
import { getRegistry } from '../session/registry-instance'
import { toSessionRowOut } from './session-status'
import { taskSessionsDir } from './task-paths'

/** session 启动失败时的进程内事件，供自检等内部订阅者使用 */
export const sessionFailedEmitter = new EventEmitter()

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

    // 关闭数据库记录 + 设置结束原因
    const updated = closeSession(db, sessionId)
    if (updated) {
      updateEndedReason(db, sessionId, 'failed')
      // 重新读取以获得 ended_reason
      const fresh = getSession(db, sessionId)!
      try {
        broadcastSessionUpdated(toSessionRowOut(getRegistry(), fresh))
      } catch {
        // registry 未初始化，用简单格式广播（补齐 store_path，保持与 toSessionRowOut 一致）
        broadcastSessionUpdated(
          SessionRowSchema.parse({
            ...fresh,
            store_path: join(taskSessionsDir(fresh.task_id), `${fresh.id}.sqlite`),
            status: 'failed',
          }),
        )
      }
    }

    // 写 system comment 到任务时间线
    if (taskId) {
      try {
        // 查询 Agent 获取 provider_id，补充错误上下文
        const agent = session ? getAgent(db, session.agent_id) : undefined
        const providerId = agent?.provider_id || 'unknown'

        // 动态 import 避免 session-failure → task-event 静态循环依赖
        import('../handlers/task-event.js')
          .then(({ handleTaskEvent }) =>
            handleTaskEvent(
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
            ),
          )
          .catch(() => {
            // best-effort, 不阻塞 session 清理
          })
      } catch {
        // best-effort
      }
    }

    // 通知内部订阅者（自检等）session 启动失败
    try {
      sessionFailedEmitter.emit('failed', {
        sessionId,
        taskId: taskId ?? null,
        errorMessage,
      })
    } catch {
      // best-effort, 不影响 session 清理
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
