import { and, eq, isNull } from 'drizzle-orm'
import { tasks } from './db/schema.js'
import { isPrivilegedExecutorTask } from './privileged-executor.js'
import { isParentExecutorOf } from './request-author-context.js'
import type { Author, LockedTask, TaskTransaction } from './task-events.js'

export interface OwnerAccess {
  /** 操作人是任务负责人本人（含刚被补为负责人）。 */
  taskOwner: boolean
  /** 负责人本人或特权 executor（不含父任务代行）。 */
  ownerOrPrivileged: boolean
  /** 负责人权限：负责人本人 / 特权 executor / 直属父任务的 executor 分身。 */
  ownerForm: boolean
}

/**
 * 负责人权限的唯一入口。
 *
 * 1) 写前兜底：任务负责人为空且操作人是创建人时，先把创建人设为负责人（同一事务、幂等）；
 * 2) 判定：负责人本人 / 负责人或特权 executor / 负责人权限（再加直属父任务 executor 分身）。
 *
 * 需要负责人权限的写操作都从这里取判定，不要各自复刻条件。
 */
export async function resolveOwnerAccess(
  tx: TaskTransaction,
  task: LockedTask,
  author: Author,
  authorTask?: LockedTask,
): Promise<OwnerAccess> {
  if (
    task.ownerUserId === null &&
    author.type === 'user' &&
    author.id !== null &&
    task.createdByUserId !== null &&
    Number(task.createdByUserId) === author.id
  ) {
    // 只补空负责人：并发下已有别的负责人时不覆盖（行锁之外再加一层条件）。
    const [updated] = await tx
      .update(tasks)
      .set({ ownerUserId: author.id })
      .where(and(eq(tasks.id, task.id), isNull(tasks.ownerUserId)))
      .returning({ ownerUserId: tasks.ownerUserId })
    if (updated) task.ownerUserId = updated.ownerUserId
  }

  const taskOwner =
    author.type === 'user' &&
    author.id !== null &&
    task.ownerUserId !== null &&
    Number(task.ownerUserId) === author.id
  const ownerOrPrivileged =
    taskOwner ||
    (author.type === 'agent' && isPrivilegedExecutorTask(authorTask ?? task, author.id))

  return {
    taskOwner,
    ownerOrPrivileged,
    ownerForm: ownerOrPrivileged || isParentExecutorOf(author, authorTask, task),
  }
}
