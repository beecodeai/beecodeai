import type Database from 'better-sqlite3'
import { z } from 'zod'
import { getRow, objectNotFound } from './business-shared.js'
import { RpcError, type RpcHandler } from './rpc.js'
import type { Author } from './task-events.js'

type Context = {
  sessionId: string
  agentId: string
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
      sessionId: z.string().min(1),
      agentId: z.string().min(1),
      taskId: z.number().int().positive(),
    })
    .safeParse(value)
  if (!result.success) throw new RpcError('InvalidParams', 'Invalid Session context')
  return result.data
}
export function resolveRequestAuthor(ctx: Parameters<RpcHandler>[0]): Author {
  if (!ctx.sessionContext) return { type: 'human', id: null, taskId: null }
  const context = parseContext(ctx.sessionContext)
  const db = ctx.deps.db.sqlite
  const session = getRow(db, 'sessions', context.sessionId)
  if (!session)
    throw new RpcError('SessionNotFound', 'Session not found', { sessionId: context.sessionId })
  const taskId = Number(session.taskId)
  const agentId = String(session.agentId)
  const task = getRow(db, 'tasks', taskId)
  if (!task) objectNotFound('task', taskId)
  return { type: 'agent', id: agentId, taskId }
}

export function isPrivilegedExecutor(db: Database.Database, author: Author): boolean {
  if (author.type !== 'agent' || author.taskId === null) return false
  const task = getRow(db, 'tasks', author.taskId)
  if (!task) return false
  const activeAgentIds = JSON.parse(String(task.agentIds)) as string[]
  return (
    task.status === 'open' &&
    Boolean(task.privilegedMode) &&
    task.executorAgentId === author.id &&
    activeAgentIds.includes(author.id)
  )
}

export function isActiveTaskRole(
  db: Database.Database,
  author: Author,
  taskId: number,
  role: 'executor' | 'reviewer',
): boolean {
  if (author.type !== 'agent' || author.taskId !== taskId) return false
  const task = getRow(db, 'tasks', taskId)
  if (task?.status !== 'open') return false
  const activeAgentIds = JSON.parse(String(task.agentIds)) as string[]
  const roleAgentId = role === 'executor' ? task.executorAgentId : task.reviewerAgentId
  return roleAgentId === author.id && activeAgentIds.includes(author.id)
}
