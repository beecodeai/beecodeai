import { eq } from 'drizzle-orm'
import type { ServerOrm } from './db/database.js'
import { tasks } from './db/schema.js'

/**
 * 特权执行者的唯一判定（低层单真源，只依赖 drizzle + schema）。
 *
 * 语义：任务 open ∧ 开启特权模式 ∧ agent 是该任务 executor ∧ 在册成员。
 * request-author-context 与 repo-visibility 共用这一份；放在低层模块是为了
 * 避免 repo-visibility ↔ business-shared 的循环依赖（business-shared 依赖 repo-visibility）。
 */
export async function isPrivilegedExecutorByTask(
  db: ServerOrm,
  agentId: number,
  taskId: number,
): Promise<boolean> {
  const [task] = await db.select().from(tasks).where(eq(tasks.id, taskId)).limit(1)
  if (!task) return false
  return (
    task.status === 'open' &&
    task.privilegedMode &&
    task.executorAgentId === agentId &&
    task.agentIds.includes(agentId)
  )
}
