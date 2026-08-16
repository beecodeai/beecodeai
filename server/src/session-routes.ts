import { z } from 'zod'
import { getRow, parse, type Register, sql, stamp } from './business-shared.js'
import { RpcError, type RpcHandler } from './rpc.js'
import type { EndReason } from './session-planner.js'

const list: RpcHandler = async (ctx, raw) => {
  const p = parse(
    z.object({
      taskId: z.number().int().positive().optional(),
      agentId: z.string().optional(),
      computerId: z.string().optional(),
      desiredState: z.enum(['active', 'ended']).optional(),
      lastStatus: z.string().optional(),
    }),
    raw,
  )
  let q = 'SELECT * FROM sessions WHERE 1=1'
  const v: string[] = []
  for (const k of ['taskId', 'agentId', 'computerId', 'desiredState', 'lastStatus'] as const)
    if (p[k]) {
      q += ` AND ${k}=?`
      v.push(p[k] as string)
    }
  return {
    items: sql(ctx)
      .prepare(`${q} ORDER BY createdAt,id`)
      .all(...v),
  }
}
const get: RpcHandler = async (ctx, raw) => {
  const p = parse(z.object({ sessionId: z.string() }), raw),
    r = getRow(sql(ctx), 'sessions', p.sessionId)
  if (!r) throw new RpcError('SessionNotFound', 'Session not found', { sessionId: p.sessionId })
  return r
}
const end =
  (reason: EndReason): RpcHandler =>
  async (ctx, raw) => {
    const p = parse(z.object({ sessionId: z.string() }), raw),
      db = sql(ctx)
    const r = getRow(db, 'sessions', p.sessionId)
    if (!r) throw new RpcError('SessionNotFound', 'Session not found', { sessionId: p.sessionId })
    if (r.desiredState === 'active') {
      const at = stamp()
      db.prepare(
        "UPDATE sessions SET desiredState='ended',desiredReason=?,desiredEndedAt=?,updatedAt=? WHERE id=?",
      ).run(reason, at, at, p.sessionId)
    }
    void ctx.deps.coordinator.endSession(p.sessionId, reason as 'close' | 'abandon', ctx.requestId)
    return { accepted: true, sessionId: p.sessionId }
  }
export function registerSessionRoutes(r: Register) {
  r('session/list', list)
  r('session/get', get)
  r('session/close', end('close'))
  r('session/abandon', end('abandon'))
}
