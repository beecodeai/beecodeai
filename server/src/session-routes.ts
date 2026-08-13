import { z } from 'zod'
import { getRow, parse, type Register, sql, stamp, strict } from './business-shared.js'
import { RpcError, type RpcHandler } from './rpc.js'
import type { EndReason } from './session-planner.js'

const list: RpcHandler = async (ctx, raw) => {
  const p = parse(
    strict({
      task_id: z.string().optional(),
      agent_id: z.string().optional(),
      computer_id: z.string().optional(),
      desired_state: z.enum(['active', 'ended']).optional(),
      last_status: z.string().optional(),
    }),
    raw,
  )
  let q = 'SELECT * FROM sessions WHERE 1=1'
  const v: string[] = []
  for (const k of ['task_id', 'agent_id', 'computer_id', 'desired_state', 'last_status'] as const)
    if (p[k]) {
      q += ` AND ${k}=?`
      v.push(p[k] as string)
    }
  return {
    sessions: sql(ctx)
      .prepare(`${q} ORDER BY created_at,id`)
      .all(...v),
  }
}
const get: RpcHandler = async (ctx, raw) => {
  const p = parse(strict({ id: z.string() }), raw),
    r = getRow(sql(ctx), 'sessions', p.id)
  if (!r) throw new RpcError('SessionNotFound', 'Session not found', { session_id: p.id })
  return r
}
const end =
  (reason: EndReason): RpcHandler =>
  async (ctx, raw) => {
    const p = parse(strict({ session_id: z.string() }), raw),
      db = sql(ctx)
    const r = getRow(db, 'sessions', p.session_id)
    if (!r) throw new RpcError('SessionNotFound', 'Session not found', { session_id: p.session_id })
    if (r.desired_state === 'active') {
      const at = stamp()
      db.prepare(
        "UPDATE sessions SET desired_state='ended',desired_reason=?,desired_ended_at=?,updated_at=? WHERE id=?",
      ).run(reason, at, at, p.session_id)
    }
    void ctx.deps.coordinator.endSession(p.session_id, reason as 'close' | 'abandon', ctx.requestId)
    return { accepted: true, session_id: p.session_id }
  }
export function registerSessionRoutes(r: Register) {
  r('session/list', list)
  r('session/get', get)
  r('session/close', end('close'))
  r('session/abandon', end('abandon'))
}
