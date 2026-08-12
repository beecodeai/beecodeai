import { z } from 'zod'
import { getRow, objectNotFound, strict, stringArray } from './business-shared.js'
import { RpcError, type RpcHandler } from './rpc.js'
import type { Author } from './task-events.js'

type Context = {
  server_url: string
  daemon_url: string
  session_id: string
  agent_id: string
  task_id: string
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
    session_id: z.string().min(1),
    agent_id: z.string().min(1),
    task_id: z.string().min(1),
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
  const session = getRow(db, 'sessions', context.session_id)
  if (!session)
    throw new RpcError('SessionNotFound', 'Session not found', { session_id: context.session_id })
  if (session.task_id !== context.task_id || session.agent_id !== context.agent_id)
    throw new RpcError('PermissionDenied', 'Session context relation mismatch')
  const task = getRow(db, 'tasks', context.task_id)
  if (!task) objectNotFound('task', context.task_id)
  if (
    ![...stringArray(task.agent_ids), ...stringArray(task.paused_agent_ids)].includes(
      context.agent_id,
    )
  )
    throw new RpcError('PermissionDenied', 'Agent is not a Task member')
  return { type: 'agent', id: context.agent_id, taskId: context.task_id }
}
export function ensureRequestAuthorNotSpoofed(raw: Record<string, unknown>, author: Author) {
  for (const [key, expected] of [
    ['author_type', author.type],
    ['author_id', author.id],
    ['author_task_id', author.taskId],
  ] as const)
    if (raw[key] !== undefined && raw[key] !== expected)
      throw new RpcError('InvalidParams', 'Author conflicts with Session context')
}
