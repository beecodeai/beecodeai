import { eq } from 'drizzle-orm'
import type { ServerDbHandle } from './db/database.js'
import { tasks } from './db/schema.js'

/** 判定所需的 task 行最小字段；LockedTask / 完整 task 行结构兼容。 */
type PrivilegedTaskLike = {
  status: string
  privilegedMode: boolean
  ownerUserId: number | null
  executorAgentId: number | null
  agentIds: number[]
}

/**
 * 特权执行者的唯一判定（纯函数）。
 *
 * 语义：任务 open ∧ 开启特权 ∧ 有任务负责人 ∧ agent 是该任务 executor ∧ 在册成员。
 * 特权的权限来源是任务负责人（负责人 2026-10-13 口径）；负责人缺失即未开启（fail-closed）。
 * request-author-context 与 repo-visibility 共用这一份；放在低层模块是为了
 * 避免 repo-visibility 与 business-shared 的循环依赖（business-shared 依赖 repo-visibility）。
 */
export function isPrivilegedExecutorTask(task: PrivilegedTaskLike, agentId: number): boolean {
  return (
    task.ownerUserId !== null &&
    task.ownerUserId !== undefined &&
    task.status === 'open' &&
    task.privilegedMode &&
    task.executorAgentId === agentId &&
    task.agentIds.includes(agentId)
  )
}

export type PrivilegedExecutorState =
  | { privileged: false }
  | { privileged: true; ownerUserId: number }

/** 读 task 行后的特权状态；任务负责人 id 仅在 privileged=true 时返回。 */
export async function resolvePrivilegedExecutorState(
  db: ServerDbHandle,
  agentId: number,
  taskId: number,
): Promise<PrivilegedExecutorState> {
  const [task] = await db.select().from(tasks).where(eq(tasks.id, taskId)).limit(1)
  if (!task || !isPrivilegedExecutorTask(task, agentId)) return { privileged: false }
  return { privileged: true, ownerUserId: Number(task.ownerUserId) }
}

export async function isPrivilegedExecutorByTask(
  db: ServerDbHandle,
  agentId: number,
  taskId: number,
): Promise<boolean> {
  return (await resolvePrivilegedExecutorState(db, agentId, taskId)).privileged
}
