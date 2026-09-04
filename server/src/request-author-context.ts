import { and, eq, isNull } from 'drizzle-orm'
import { z } from 'zod'
import { IdSchema, numberArray } from './business-shared.js'
import type { ServerOrm } from './db/database.js'
import { agents, sessions, tasks } from './db/schema.js'
import { RpcError, type RpcHandler } from './rpc.js'
import type { Author } from './task-events.js'

type Context = {
  sessionId: number
  agentId: number
  taskId: number
}

function parseContext(encoded: string): Context {
  if (!/^[A-Za-z0-9_-]+$/.test(encoded))
    throw new RpcError('InvalidParams', 'Invalid Session context')
  let value: unknown
  try {
    value = JSON.parse(Buffer.from(encoded, 'base64url').toString())
  } catch {
    throw new RpcError('InvalidParams', 'Invalid Session context')
  }
  const result = z
    .object({
      sessionId: IdSchema,
      agentId: IdSchema,
      taskId: z.number().int().positive(),
    })
    .safeParse(value)
  if (!result.success) throw new RpcError('InvalidParams', 'Invalid Session context')
  return result.data
}

export async function resolveRequestAuthor(ctx: Parameters<RpcHandler>[0]): Promise<Author> {
  if (ctx.sessionContext === undefined)
    return { type: 'human', id: ctx.humanPrincipal?.userId ?? null, taskId: null }
  const context = parseContext(ctx.sessionContext)
  const [session] = await ctx.deps.db.orm
    .select({ taskId: sessions.taskId, agentId: sessions.agentId })
    .from(sessions)
    .innerJoin(agents, eq(agents.id, sessions.agentId))
    .where(and(eq(sessions.id, context.sessionId), isNull(agents.deletedAt)))
    .limit(1)
  if (!session)
    throw new RpcError('SessionNotFound', 'Session not found', { sessionId: context.sessionId })
  const [task] = await ctx.deps.db.orm
    .select({ id: tasks.id })
    .from(tasks)
    .where(eq(tasks.id, session.taskId))
    .limit(1)
  if (!task)
    throw new RpcError('ObjectNotFound', 'task not found', {
      objectType: 'task',
      objectId: String(session.taskId),
    })
  return { type: 'agent', id: session.agentId, taskId: session.taskId }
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
