import { eq } from 'drizzle-orm'
import { numberArray } from './business-shared.js'
import type { ServerOrm } from './db/database.js'
import { tasks } from './db/schema.js'
import { RpcError, type RpcHandler } from './rpc.js'
import type { Author, LockedTask } from './task-events.js'

export async function resolveRequestAuthor(ctx: Parameters<RpcHandler>[0]): Promise<Author> {
  if (!ctx.agentPrincipal)
    return { type: 'human', id: ctx.humanPrincipal?.userId ?? null, taskId: null }
  const [task] = await ctx.deps.db.orm
    .select({ id: tasks.id })
    .from(tasks)
    .where(eq(tasks.id, ctx.agentPrincipal.taskId))
    .limit(1)
  if (!task)
    throw new RpcError('ObjectNotFound', 'task not found', {
      objectType: 'task',
      objectId: String(ctx.agentPrincipal.taskId),
    })
  return {
    type: 'agent',
    id: ctx.agentPrincipal.agentId,
    taskId: ctx.agentPrincipal.taskId,
  }
}

export async function isPrivilegedExecutor(db: ServerOrm, author: Author): Promise<boolean> {
  if (author.type !== 'agent' || author.taskId === null) return false
  const [task] = await db.select().from(tasks).where(eq(tasks.id, author.taskId)).limit(1)
  if (!task) return false
  return (
    task.status === 'open' &&
    task.privilegedMode &&
    task.executorAgentId === author.id &&
    numberArray(task.agentIds).includes(author.id)
  )
}

export async function isActiveTaskRole(
  db: ServerOrm,
  author: Author,
  taskId: number,
  role: 'executor' | 'reviewer',
): Promise<boolean> {
  if (author.type !== 'agent' || author.taskId !== taskId) return false
  const [task] = await db.select().from(tasks).where(eq(tasks.id, taskId)).limit(1)
  if (task?.status !== 'open') return false
  const roleAgentId = role === 'executor' ? task.executorAgentId : task.reviewerAgentId
  return roleAgentId === author.id && numberArray(task.agentIds).includes(author.id)
}

/**
 * 直属父 executor：authorTask 是 open 任务、author 是其 executor 且为在册成员，
 * 且 childTask 的 parentTaskId 指向 authorTask。仅限定直属一层，不含 Repo 校验。
 */
export function isParentExecutorOf(
  author: Author,
  authorTask: LockedTask | undefined,
  childTask: LockedTask,
): boolean {
  return (
    author.type === 'agent' &&
    authorTask !== undefined &&
    authorTask.status === 'open' &&
    authorTask.executorAgentId === author.id &&
    numberArray(authorTask.agentIds).includes(author.id) &&
    childTask.parentTaskId === authorTask.id
  )
}
