import { z } from 'zod'
import { getRow, objectNotFound } from './business-shared.js'
import { RpcError, type RpcHandler } from './rpc.js'
import type { Author } from './task-events.js'

type Context = {
  sessionId: string
  agentId: string
  taskId: string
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
      taskId: z.string().min(1),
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
  if (session?.desiredState !== 'active')
    throw new RpcError('SessionNotFound', 'Session not found', { sessionId: context.sessionId })
  const taskId = String(session.taskId)
  const agentId = String(session.agentId)
  const task = getRow(db, 'tasks', taskId)
  if (!task) objectNotFound('task', taskId)
  return { type: 'agent', id: agentId, taskId }
}
