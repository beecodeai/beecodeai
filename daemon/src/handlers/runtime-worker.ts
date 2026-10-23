import { z } from 'zod'
import { parseInbound } from '../api-helpers'
import { RpcError, type RpcHandler } from '../rpc'
import { runtimeWorkerRegistry } from '../runtime/worker/runtime-worker-registry'
import { WorkerStartupResultSchema } from '../runtime/worker/worker-protocol'

const AttachParamsSchema = z
  .object({
    sessionId: z.number().int().positive().safe(),
    workerInstanceId: z.string().min(1),
    pid: z.number().int().positive(),
  })
  .strict()

const BootstrapParamsSchema = z
  .object({
    sessionId: z.number().int().positive().safe(),
    workerInstanceId: z.string().min(1),
    port: z.number().int().min(1).max(65_535),
  })
  .strict()

const MessageCommittedParamsSchema = z
  .object({
    sessionId: z.number().int().positive().safe(),
    workerInstanceId: z.string().min(1),
    committedThrough: z.number().int().nonnegative(),
  })
  .strict()

const InterruptUnsettledParamsSchema = z
  .object({
    sessionId: z.number().int().positive().safe(),
    workerInstanceId: z.string().min(1),
  })
  .strict()

export const handleRuntimeWorkerAttach: RpcHandler<Record<string, unknown>, null> = async (
  _ctx,
  rawParams,
) => {
  const params = parseInbound('daemon/runtimeWorker/attach', AttachParamsSchema, rawParams)
  try {
    await runtimeWorkerRegistry.attach(params.sessionId, params.pid, params.workerInstanceId)
  } catch (error) {
    throw new RpcError('SessionNotFound', error instanceof Error ? error.message : String(error))
  }
  return null
}

export const handleRuntimeWorkerBootstrap: RpcHandler = async (_ctx, rawParams) => {
  const params = parseInbound('daemon/runtimeWorker/bootstrap', BootstrapParamsSchema, rawParams)
  try {
    return await runtimeWorkerRegistry.bootstrap(
      params.sessionId,
      params.port,
      params.workerInstanceId,
    )
  } catch (error) {
    throw new RpcError('SessionNotFound', error instanceof Error ? error.message : String(error))
  }
}

export const handleRuntimeWorkerStartupResult: RpcHandler<Record<string, unknown>, null> = async (
  _ctx,
  rawParams,
) => {
  const params = parseInbound(
    'daemon/runtimeWorker/startupResult',
    WorkerStartupResultSchema,
    rawParams,
  )
  try {
    runtimeWorkerRegistry.reportStartupResult(params.sessionId, params, params.workerInstanceId)
  } catch (error) {
    throw new RpcError('SessionNotFound', error instanceof Error ? error.message : String(error))
  }
  return null
}

export const handleRuntimeWorkerInterruptUnsettled: RpcHandler<
  Record<string, unknown>,
  null
> = async (_ctx, rawParams) => {
  const params = parseInbound(
    'daemon/runtimeWorker/interruptUnsettled',
    InterruptUnsettledParamsSchema,
    rawParams,
  )
  try {
    runtimeWorkerRegistry.reportInterruptUnsettled(params.sessionId, params.workerInstanceId)
  } catch (error) {
    if (error instanceof RpcError) throw error
    throw new RpcError('SessionNotFound', error instanceof Error ? error.message : String(error))
  }
  return null
}

export const handleRuntimeWorkerMessageCommitted: RpcHandler<
  Record<string, unknown>,
  null
> = async (_ctx, rawParams) => {
  const params = parseInbound(
    'daemon/runtimeWorker/messageCommitted',
    MessageCommittedParamsSchema,
    rawParams,
  )
  try {
    runtimeWorkerRegistry.reportCommitted(
      params.sessionId,
      params.committedThrough,
      params.workerInstanceId,
    )
  } catch (error) {
    if (error instanceof RpcError) throw error
    throw new RpcError('SessionNotFound', error instanceof Error ? error.message : String(error))
  }
  return null
}
