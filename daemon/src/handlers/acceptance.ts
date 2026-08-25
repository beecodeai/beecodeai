import { z } from 'zod'
import { parseInbound } from '../api-helpers'
import { RpcError, type RpcHandler } from '../rpc'

const id = z.number().int().positive().safe()
const daemonInstanceId = z.string().min(1)
const identitySchema = z.object({ computerId: id, daemonInstanceId }).strict()
const terminateWorkerSchema = identitySchema.extend({ sessionId: id }).strict()
const terminateSelfSchema = identitySchema

export interface AcceptanceOperations {
  getIdentity(): { computerId: number; daemonInstanceId: string }
  terminateWorker(sessionId: number): Promise<{ sessionId: number; instanceId: string }>
  scheduleAbnormalExit(): void
}

function assertCurrentIdentity(
  operations: AcceptanceOperations,
  requested: { computerId: number; daemonInstanceId: string },
): void {
  const current = operations.getIdentity()
  if (
    current.computerId !== requested.computerId ||
    current.daemonInstanceId !== requested.daemonInstanceId
  )
    throw new RpcError('DaemonInstanceSuperseded', 'Daemon instance is no longer current')
}

export function createAcceptanceHandlers(operations: AcceptanceOperations): {
  terminateWorker: RpcHandler
  terminateSelf: RpcHandler
} {
  return {
    terminateWorker: async (_ctx, raw) => {
      const { computerId, daemonInstanceId, sessionId } = parseInbound(
        'daemon/acceptance/terminateWorker',
        terminateWorkerSchema,
        raw,
      )
      assertCurrentIdentity(operations, { computerId, daemonInstanceId })
      const terminated = await operations.terminateWorker(sessionId)
      return {
        status: 'terminated' as const,
        computerId,
        daemonInstanceId,
        sessionId: terminated.sessionId,
        workerInstanceId: terminated.instanceId,
      }
    },
    terminateSelf: async (ctx, raw) => {
      const { computerId, daemonInstanceId } = parseInbound(
        'daemon/acceptance/terminateSelf',
        terminateSelfSchema,
        raw,
      )
      assertCurrentIdentity(operations, { computerId, daemonInstanceId })
      ctx.deferAfterResponse(operations.scheduleAbnormalExit)
      return {
        status: 'scheduled' as const,
        computerId,
        daemonInstanceId,
        exitCode: 1 as const,
      }
    },
  }
}
