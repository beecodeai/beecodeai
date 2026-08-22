import { z } from 'zod'
import { IdSchema, parse, type Register } from './business-shared.js'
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

const report: RpcHandler = async (ctx, raw) => {
  const p = parse(
    z.object({
      computerId: IdSchema,
      instanceId: z.string().min(1).max(200),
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
  await ctx.deps.statusProjector.applyReport(p)
  return { status: 'acknowledged', reportSeq: p.reportSeq }
}
export function registerDaemonStatusRoutes(r: Register) {
  r('daemon/computer/reportStatus', report)
}
