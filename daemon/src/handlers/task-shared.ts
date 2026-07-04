/**
 * Task 共享工具 — closeTaskSessions + collectUserCommentsBeforeAgent
 *
 * 从 task-lifecycle.ts 和 task-recurring.ts 提取，消除重复代码。
 */
import type { DrizzleDb } from '../db/database'
import { closeSession, listUnfinishedSessions } from '../db/sessions'
import type { HandlerCtx } from '../rpc'
import { toSessionRowOut } from '../services/session-status'
import { broadcastSessionUpdated } from './broadcast'
import { listTaskEvents } from './task-event'

/**
 * 关闭 task 关联的所有未结束 session。
 * 涉及 registry 异步操作，放事务外执行。
 */
export async function closeTaskSessions(
  ctx: HandlerCtx,
  db: DrizzleDb,
  taskId: string,
): Promise<void> {
  const unfinishedSessions = listUnfinishedSessions(db).filter((s) => s.task_id === taskId)
  for (const session of unfinishedSessions) {
    try {
      await ctx.registry.close(session.id)
    } catch {
      // session 可能已关闭，忽略
    }
    const updated = closeSession(db, session.id)
    if (updated) {
      broadcastSessionUpdated(toSessionRowOut(ctx.registry, updated))
    }
  }
}

/**
 * 收集第一条 Agent 评论前的所有用户评论，合并为 description。
 * 用于 close 重复任务时复制到新实例。
 */
export function collectUserCommentsBeforeAgent(taskId: string): string | undefined {
  const events = listTaskEvents(taskId)
  const userComments: string[] = []
  for (const event of events) {
    if (event.type !== 'comment') continue
    if (event.author_type === 'agent') break
    if ('content' in event && event.content) {
      userComments.push(event.content)
    }
  }
  return userComments.length > 0 ? userComments.join('\n\n') : undefined
}
