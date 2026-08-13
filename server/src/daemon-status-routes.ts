import { z } from 'zod'
import { parse, type Register, sql, strict } from './business-shared.js'
import { sessionAuthority } from './daemon-authority.js'
import type { RpcHandler } from './rpc.js'

const changed: RpcHandler = async (ctx, raw) => {
  const p = parse(strict({ sessionId: z.string() }), raw)
  sessionAuthority(sql(ctx), p.sessionId)
  await ctx.deps.statusProjector.refresh(p.sessionId)
  return { status: 'accepted' }
}
export function registerDaemonStatusRoutes(r: Register) {
  r('daemon/session/statusChanged', changed)
}
