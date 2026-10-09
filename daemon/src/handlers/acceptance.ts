import { z } from 'zod'
import { parseInbound } from '../api-helpers'
import { RpcError, type RpcHandler } from '../rpc'

const id = z.number().int().positive().safe()
const daemonInstanceId = z.string().min(1)
const identitySchema = z.object({ computerId: id, daemonInstanceId })
const terminateWorkerSchema = identitySchema.extend({ sessionId: id })
const terminateSelfSchema = identitySchema

export interface AcceptanceOperations {
  getIdentity(): { computerId: number; daemonInstanceId: string }
  terminateWorker(sessionId: number): Promise<{ sessionId: number; instanceId: string }>
  scheduleAbnormalExit(): void
  /** 走与 SIGTERM 相同的优雅停机路径（drainRuntimes），随后以非零码退出让 supervisor 重启。 */
  scheduleGracefulExit(): void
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
  terminateSelfGracefully: RpcHandler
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
    terminateSelfGracefully: async (ctx, raw) => {
      const { computerId, daemonInstanceId } = parseInbound(
        'daemon/acceptance/terminateSelfGracefully',
        terminateSelfSchema,
        raw,
      )
      assertCurrentIdentity(operations, { computerId, daemonInstanceId })
      ctx.deferAfterResponse(operations.scheduleGracefulExit)
      return {
        status: 'scheduled' as const,
        computerId,
        daemonInstanceId,
        exitCode: 1 as const,
      }
    },
  }
}
