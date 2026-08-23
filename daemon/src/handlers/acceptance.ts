import { z } from 'zod'
import { parseInbound } from '../api-helpers'
import type { RpcHandler } from '../rpc'

const id = z.number().int().positive().safe()
const terminateWorkerSchema = z.object({ sessionId: id }).strict()
const terminateSelfSchema = z.object({}).strict()

export interface AcceptanceOperations {
  terminateWorker(sessionId: number): Promise<{ sessionId: number; instanceId: string }>
  scheduleAbnormalExit(): void
}

export function createAcceptanceHandlers(operations: AcceptanceOperations): {
  terminateWorker: RpcHandler
  terminateSelf: RpcHandler
} {
  return {
    terminateWorker: async (_ctx, raw) => {
      const { sessionId } = parseInbound(
        'daemon/acceptance/terminateWorker',
        terminateWorkerSchema,
        raw,
      )
      const terminated = await operations.terminateWorker(sessionId)
      return {
        status: 'terminated' as const,
        sessionId: terminated.sessionId,
        workerInstanceId: terminated.instanceId,
      }
    },
    terminateSelf: async (ctx, raw) => {
      parseInbound('daemon/acceptance/terminateSelf', terminateSelfSchema, raw)
      ctx.deferAfterResponse(operations.scheduleAbnormalExit)
      return { status: 'scheduled' as const, exitCode: 1 as const }
    },
  }
}
