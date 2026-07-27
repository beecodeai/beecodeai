import { z } from 'zod'
import { parseInbound } from '../api-helpers'
import { RpcError, type RpcHandler } from '../rpc'
import { runtimeWorkerRegistry } from '../runtime/worker/runtime-worker-registry'

const ReadyParamsSchema = z
  .object({
    sessionId: z.string().min(1),
    port: z.number().int().min(1).max(65_535),
  })
  .strict()

const MessageCommittedParamsSchema = z
  .object({
    sessionId: z.string().min(1),
    committedThrough: z.number().int().nonnegative(),
  })
  .strict()

export const handleRuntimeWorkerReady: RpcHandler<Record<string, unknown>, null> = async (
  _ctx,
  rawParams,
) => {
  const params = parseInbound('runtimeWorker/ready', ReadyParamsSchema, rawParams)
  try {
    runtimeWorkerRegistry.reportReady(params.sessionId, params.port)
  } catch (error) {
    throw new RpcError('SessionNotFound', error instanceof Error ? error.message : String(error))
  }
  return null
}

export const handleRuntimeWorkerMessageCommitted: RpcHandler<
  Record<string, unknown>,
  null
> = async (_ctx, rawParams) => {
  const params = parseInbound(
    'runtimeWorker/messageCommitted',
    MessageCommittedParamsSchema,
    rawParams,
  )
  runtimeWorkerRegistry.reportCommitted(params.sessionId, params.committedThrough)
  return null
}
