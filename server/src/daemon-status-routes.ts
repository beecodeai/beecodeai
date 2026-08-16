import { z } from 'zod'
import { IdSchema, parse, type Register, sql } from './business-shared.js'
import { sessionAuthority } from './daemon-authority.js'
import type { RpcHandler } from './rpc.js'

const changed: RpcHandler = async (ctx, raw) => {
  const p = parse(z.object({ sessionId: IdSchema }), raw)
  sessionAuthority(sql(ctx), p.sessionId)
  const observedStatus = await ctx.deps.statusProjector.acknowledge(p.sessionId)
  return { status: 'acknowledged', sessionId: p.sessionId, observedStatus }
}
export function registerDaemonStatusRoutes(r: Register) {
  r('daemon/session/statusChanged', changed)
}
