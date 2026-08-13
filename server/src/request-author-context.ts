import { z } from 'zod'
import { getRow, objectNotFound, strict, stringArray } from './business-shared.js'
import { RpcError, type RpcHandler } from './rpc.js'
import type { Author } from './task-events.js'

type Context = {
  server_url: string
  daemon_url: string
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
  const result = strict({
    server_url: z.url(),
    daemon_url: z.url(),
    sessionId: z.string().min(1),
    agentId: z.string().min(1),
    taskId: z.string().min(1),
  }).safeParse(value)
  if (!result.success) throw new RpcError('InvalidParams', 'Invalid Session context')
  for (const rawUrl of [result.data.server_url, result.data.daemon_url]) {
    const url = new URL(rawUrl)
    if (!['http:', 'https:'].includes(url.protocol) || url.search || url.hash)
      throw new RpcError('InvalidParams', 'Invalid Session context URL')
  }
  return result.data
}
export function resolveRequestAuthor(ctx: Parameters<RpcHandler>[0]): Author {
  if (!ctx.sessionContext) return { type: 'human', id: null, taskId: null }
  const context = parseContext(ctx.sessionContext)
  const db = ctx.deps.db.sqlite
  const session = getRow(db, 'sessions', context.sessionId)
  if (!session)
    throw new RpcError('SessionNotFound', 'Session not found', { sessionId: context.sessionId })
  if (session.taskId !== context.taskId || session.agentId !== context.agentId)
    throw new RpcError('PermissionDenied', 'Session context relation mismatch')
  const task = getRow(db, 'tasks', context.taskId)
  if (!task) objectNotFound('task', context.taskId)
  if (
    ![...stringArray(task.agentIds), ...stringArray(task.pausedAgentIds)].includes(context.agentId)
  )
    throw new RpcError('PermissionDenied', 'Agent is not a Task member')
  return { type: 'agent', id: context.agentId, taskId: context.taskId }
}
export function ensureRequestAuthorNotSpoofed(raw: Record<string, unknown>, author: Author) {
  for (const [key, expected] of [
    ['authorType', author.type],
    ['authorId', author.id],
    ['authorTaskId', author.taskId],
  ] as const)
    if (raw[key] !== undefined && raw[key] !== expected)
      throw new RpcError('InvalidParams', 'Author conflicts with Session context')
}
