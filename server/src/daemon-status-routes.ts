import { z } from 'zod'
import { IdSchema, parse, type Register } from './business-shared.js'
import { assertComputerIdentity, assertSessionBelongsToComputer } from './computer-principal.js'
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

/**
 * 心跳只上报 reportSeq/sessions 并刷新 lastSeenAt；注册（instanceId/platform/arch）
 * 由反向隧道的就绪握手完成。applyReport 会校验 instanceId：被 supersede 的旧实例
 * 在此收到 DaemonInstanceSuperseded，从而停止心跳。
 */
const heartbeatSchema = z
  .object({
    computerId: IdSchema,
    instanceId: z.string().min(1).max(200),
    reportSeq: z.number().int().positive().safe(),
    sessions: z.array(
      z.object({
        sessionId: IdSchema,
        lastStatus: observedStatus,
      }),
    ),
  })
  .strict()

const heartbeat: RpcHandler = async (ctx, raw) => {
  const p = parse(heartbeatSchema, raw)
  assertComputerIdentity(ctx, p.computerId)
  for (const session of p.sessions)
    await assertSessionBelongsToComputer(ctx, session.sessionId, p.computerId)
  await ctx.deps.statusProjector.applyReport(p)
  return { status: 'acknowledged', reportSeq: p.reportSeq }
}
export function registerDaemonStatusRoutes(r: Register) {
  r('daemon/computer/heartbeat', heartbeat)
}
