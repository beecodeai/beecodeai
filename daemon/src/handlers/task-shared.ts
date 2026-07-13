/**
 * Task 共享工具 — closeTaskSessions + collectUserCommentsBeforeAgent
 *
 * 从 task-lifecycle.ts 和 task-recurring.ts 提取，消除重复代码。
 */
import type { DrizzleDb } from '../db/database'
import { listUnfinishedSessions } from '../db/sessions'
import type { HandlerCtx } from '../rpc'

/**
 * 关闭 task 关联的所有未结束 session（并行执行）。
 *
 * DB 更新 + WS 广播由 registry.close() → onSessionClosed 回调（server.ts）统一处理，
 * 此处不再重复调用 closeSession / broadcastSessionUpdated。
 */
export async function closeTaskSessions(
  ctx: HandlerCtx,
  db: DrizzleDb,
  taskId: string,
): Promise<void> {
  const unfinishedSessions = listUnfinishedSessions(db, taskId)
  await Promise.all(
    unfinishedSessions.map((session) =>
      ctx.registry.close(session.id).catch(() => {
        // session 可能已关闭，忽略
      }),
    ),
  )
}
