import { z } from 'zod'
import { assertComputer, IdSchema, parse, type Register, sql } from './business-shared.js'
import { DaemonClientError, INVALID_DAEMON_RESPONSE_MESSAGE } from './daemon-client.js'
import { RpcError, type RpcHandler } from './rpc.js'

const daemonInstanceIdSchema = z.string().min(1)

async function target(
  ctx: Parameters<RpcHandler>[0],
  computerId: number,
  daemonInstanceId: string,
): Promise<{ computerId: number; daemonInstanceId: string }> {
  const computer = await assertComputer(sql(ctx), computerId)
  if (!computer.instanceId)
    throw new RpcError('ComputerOffline', 'Computer has no registered Daemon instance', {
      computerId,
    })
  if (String(computer.instanceId) !== daemonInstanceId)
    throw new RpcError('DaemonIdentityChanged', 'Daemon identity changed before fault injection', {
      computerId,
      requestedDaemonInstanceId: daemonInstanceId,
      currentDaemonInstanceId: String(computer.instanceId),
    })
  return { computerId, daemonInstanceId }
}

async function call<T>(
  ctx: Parameters<RpcHandler>[0],
  destination: { computerId: number },
  action: string,
  body: unknown,
  schema: z.ZodType<T>,
): Promise<T> {
  try {
    return await ctx.deps.daemonClient.acceptance(
      destination.computerId,
      action,
      body,
      schema,
      ctx.requestId,
    )
  } catch (error) {
    if (!(error instanceof DaemonClientError)) throw error
    if (error.code === 'InvalidDaemonResponse')
      throw new RpcError('InvalidDaemonResponse', error.message, error.data)
    if (error.code === 'DaemonRpcError') {
      const data = error.data as { code?: string; data?: unknown } | undefined
      if (data?.code === 'DaemonInstanceSuperseded')
        throw new RpcError('DaemonIdentityChanged', error.message, data.data)
      if (data?.code === 'SessionNotFound')
        throw new RpcError('SessionNotFound', error.message, data.data)
      throw new RpcError('InvalidDaemonResponse', INVALID_DAEMON_RESPONSE_MESSAGE)
    }
    throw new RpcError('OutcomeUnknown', 'Daemon fault injection outcome is unknown')
  }
}

const terminateWorker: RpcHandler = async (ctx, raw) => {
  const request = parse(
    z.object({
      computerId: IdSchema,
      daemonInstanceId: daemonInstanceIdSchema,
      sessionId: IdSchema,
    }),
    raw,
  )
  const destination = await target(ctx, request.computerId, request.daemonInstanceId)
  return call(
    ctx,
    destination,
    'acceptance/terminateWorker',
    request,
    z.object({
      status: z.literal('terminated'),
      computerId: z.literal(request.computerId),
      daemonInstanceId: z.literal(request.daemonInstanceId),
      sessionId: z.literal(request.sessionId),
      workerInstanceId: z.string().min(1),
    }),
  )
}

const terminateDaemon: RpcHandler = async (ctx, raw) => {
  const request = parse(
    z.object({ computerId: IdSchema, daemonInstanceId: daemonInstanceIdSchema }),
    raw,
  )
  const destination = await target(ctx, request.computerId, request.daemonInstanceId)
  return call(
    ctx,
    destination,
    'acceptance/terminateSelf',
    request,
    z.object({
      status: z.literal('scheduled'),
      computerId: z.literal(request.computerId),
      daemonInstanceId: z.literal(request.daemonInstanceId),
      exitCode: z.literal(1),
    }),
  )
}

const restartDaemonGracefully: RpcHandler = async (ctx, raw) => {
  const request = parse(
    z.object({ computerId: IdSchema, daemonInstanceId: daemonInstanceIdSchema }),
    raw,
  )
  const destination = await target(ctx, request.computerId, request.daemonInstanceId)
  return call(
    ctx,
    destination,
    'acceptance/terminateSelfGracefully',
    request,
    z.object({
      status: z.literal('scheduled'),
      computerId: z.literal(request.computerId),
      daemonInstanceId: z.literal(request.daemonInstanceId),
      exitCode: z.literal(1),
    }),
  )
}

export function registerAcceptanceFaultRoutes(register: Register): void {
  register('acceptance/terminateWorker', terminateWorker)
  register('acceptance/terminateDaemon', terminateDaemon)
  register('acceptance/restartDaemonGracefully', restartDaemonGracefully)
}
