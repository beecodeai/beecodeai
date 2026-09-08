import { z } from 'zod'
import { IdSchema, parse, type Register } from './business-shared.js'
import { assertComputerIdentity, assertSessionBelongsToComputer } from './computer-principal.js'
import {
  DaemonHeartbeatRegistrationSchema,
  ensureHeartbeatRegistration,
} from './computer-registration.js'
import type { RpcHandler } from './rpc.js'

const observedStatus = z.enum([
  'not_running',
  'preparing',
  'idle',
  'turn_running',
  'turn_error',
  'ended',
  'failed',
])

const heartbeat: RpcHandler = async (ctx, raw) => {
  const p = parse(
    DaemonHeartbeatRegistrationSchema.extend({
      reportSeq: z.number().int().positive().safe(),
      sessions: z.array(
        z.object({
          sessionId: IdSchema,
          lastStatus: observedStatus,
        }),
      ),
    }),
    raw,
  )
  assertComputerIdentity(ctx, p.computerId)
  for (const session of p.sessions)
    await assertSessionBelongsToComputer(ctx, session.sessionId, p.computerId)
  await ensureHeartbeatRegistration(ctx, p)
  await ctx.deps.statusProjector.applyReport(p)
  return { status: 'acknowledged', reportSeq: p.reportSeq }
}
export function registerDaemonStatusRoutes(r: Register) {
  r('daemon/computer/heartbeat', heartbeat)
}
