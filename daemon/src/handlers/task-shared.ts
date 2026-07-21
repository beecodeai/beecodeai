/**
 * Task 共享工具 — closeTaskSessions + collectUserCommentsBeforeAgent
 *
 * 从 task-lifecycle.ts 和 task-recurring.ts 提取，消除重复代码。
 */
import type { DrizzleDb } from '../db/database'
import { closeSessionIfNull, listUnfinishedSessions } from '../db/sessions'
import type { HandlerCtx } from '../rpc'
import { toSessionRowOut } from '../services/session-status'
import { broadcastSessionUpdated } from './broadcast'

/**
 * 关闭 task 关联的所有未结束 session（并行执行）。
 *
 * 正常路径：registry.close() → onSessionClosed 回调（server.ts）处理 DB 更新 + WS 广播。
 * 兜底路径：registry 中不存在的 session（daemon 重启恢复遗漏等），closeSessionIfNull
 * 幂等补充 DB 关闭 + 广播（仅在 ended_at IS NULL 时才写入，避免与回调竞争）。
 */
export async function closeTaskSessions(
  ctx: HandlerCtx,
  db: DrizzleDb,
  taskId: string,
): Promise<void> {
  const unfinishedSessions = listUnfinishedSessions(db, taskId)

  // 并行触发 registry close（正常路径由 onSessionClosed 回调完成 DB + 广播）
  await Promise.all(
    unfinishedSessions.map((session) =>
      ctx.registry.close(session.id, { closeCause: 'task_lifecycle' }).catch(() => {
        // session 可能已关闭，忽略
      }),
    ),
  )

  // 兜底：registry 中不存在的 session 仍需设置 DB ended_at + 广播
  for (const session of unfinishedSessions) {
    const closed = closeSessionIfNull(db, session.id)
    if (closed) {
      broadcastSessionUpdated(toSessionRowOut(ctx.registry, closed))
    }
  }
}
