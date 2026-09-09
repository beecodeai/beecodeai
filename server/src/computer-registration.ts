import { and, eq, inArray, isNull } from 'drizzle-orm'
import { z } from 'zod'
import { IdSchema, stamp } from './business-shared.js'
import { recordSessionChange } from './committed-changes.js'
import { DaemonClientError } from './daemon-client.js'
import { daemonRpcError } from './daemon-error-mapping.js'
import { computers, sessions } from './db/schema.js'
import { type HandlerCtx, RpcError } from './rpc.js'

const DaemonConnectionSchema = z.object({
  computerId: IdSchema,
  instanceId: z.string().min(1).max(200),
  daemonUrl: z.string(),
})

export const DaemonRegistrationSchema = DaemonConnectionSchema.extend({
  platform: z.string().min(1).max(50),
  arch: z.string().min(1).max(50),
})
export const DaemonHeartbeatRegistrationSchema = DaemonRegistrationSchema

export type DaemonRegistration = z.infer<typeof DaemonRegistrationSchema>
type DaemonConnection = z.infer<typeof DaemonConnectionSchema> &
  Partial<Pick<DaemonRegistration, 'platform' | 'arch'>>

function normalizeEndpoint(daemonUrl: string): string {
  try {
    const url = new URL(daemonUrl)
    if (
      !['http:', 'https:'].includes(url.protocol) ||
      url.username ||
      url.password ||
      url.pathname !== '/' ||
      url.search ||
      url.hash ||
      !url.hostname
    )
      throw new Error('invalid origin')
    return url.origin
  } catch {
    throw new RpcError('InvalidDaemonUrl', 'Daemon URL must be an HTTP(S) origin')
  }
}

async function verifyCandidate(
  ctx: HandlerCtx,
  request: DaemonConnection,
  endpoint: string,
  computerToken: string,
): Promise<void> {
  try {
    await ctx.deps.daemonClient.verify(
      endpoint,
      computerToken,
      { computerId: request.computerId, instanceId: request.instanceId },
      ctx.requestId,
    )
  } catch (error) {
    if (error instanceof RpcError) throw error
    if (error instanceof DaemonClientError) {
      const rpcError = daemonRpcError(error)
      if (rpcError) throw rpcError
      if (error.code === 'InvalidDaemonResponse')
        throw new RpcError('InvalidDaemonResponse', error.message, error.data)
    }
    throw new RpcError('EndpointUnreachable', 'Daemon endpoint is unreachable')
  }
}

async function currentDaemonIsHealthy(
  ctx: HandlerCtx,
  current: {
    id: number
    instanceId: string | null
    daemonEndpoint: string | null
    computerToken: string | null
  },
): Promise<boolean> {
  if (
    current.instanceId === null ||
    current.daemonEndpoint === null ||
    current.computerToken === null
  )
    return false
  try {
    await ctx.deps.daemonClient.verify(
      current.daemonEndpoint,
      current.computerToken,
      { computerId: current.id, instanceId: current.instanceId },
      ctx.requestId,
    )
    return true
  } catch {
    return false
  }
}

async function persistRegistration(
  ctx: HandlerCtx,
  request: DaemonConnection,
  endpoint: string,
  current: { instanceId: string | null; daemonEndpoint: string | null },
): Promise<void> {
  const at = stamp()
  const changed = current.instanceId !== request.instanceId || current.daemonEndpoint !== endpoint
  const instanceChanged = current.instanceId !== null && current.instanceId !== request.instanceId
  await ctx.deps.committedChanges.transaction(ctx.deps.db.orm, async (tx, changes) => {
    const [updated] = await tx
      .update(computers)
      .set({
        daemonEndpoint: endpoint,
        instanceId: request.instanceId,
        ...(request.platform === undefined ? {} : { platform: request.platform }),
        ...(request.arch === undefined ? {} : { arch: request.arch }),
        lastSeenAt: at,
        updatedAt: at,
        ...(current.instanceId === request.instanceId ? {} : { lastReportSeq: 0 }),
      })
      .where(
        and(
          eq(computers.id, request.computerId),
          isNull(computers.deletedAt),
          current.instanceId === null
            ? isNull(computers.instanceId)
            : eq(computers.instanceId, current.instanceId),
          current.daemonEndpoint === null
            ? isNull(computers.daemonEndpoint)
            : eq(computers.daemonEndpoint, current.daemonEndpoint),
        ),
      )
      .returning({ id: computers.id })
    if (!updated)
      throw new RpcError(
        'DaemonRegistrationConflict',
        'Computer registration changed while endpoint identity was checked',
      )
    if (!instanceChanged) return
    const interrupted = await tx
      .update(sessions)
      .set({ lastStatus: 'failed', lastStatusAt: at, updatedAt: at })
      .where(
        and(
          eq(sessions.computerId, request.computerId),
          eq(sessions.desiredState, 'active'),
          inArray(sessions.lastStatus, ['preparing', 'turn_running']),
        ),
      )
      .returning()
    for (const session of interrupted) recordSessionChange(changes, 'updated', session)
  })
  ctx.deps.computerReachability.notePersistedEvidence(request.computerId, at)
  if (changed) queueMicrotask(() => ctx.deps.coordinator.enqueueComputer(request.computerId))
}

async function applyRegistration(
  ctx: HandlerCtx,
  request: DaemonConnection,
  skipHealthWhenCurrent: boolean,
): Promise<void> {
  const endpoint = normalizeEndpoint(request.daemonUrl)
  const [current] = await ctx.deps.db.orm
    .select({
      id: computers.id,
      instanceId: computers.instanceId,
      daemonEndpoint: computers.daemonEndpoint,
      platform: computers.platform,
      arch: computers.arch,
      deletedAt: computers.deletedAt,
      computerToken: computers.computerToken,
    })
    .from(computers)
    .where(eq(computers.id, request.computerId))
    .limit(1)
  if (!current)
    throw new RpcError('ComputerNotFound', 'Computer not found', {
      computerId: request.computerId,
    })
  if (current.deletedAt !== null)
    throw new RpcError('ComputerDeleted', 'Computer is deleted', {
      computerId: request.computerId,
    })
  if (current.computerToken === null)
    throw new RpcError('ComputerTokenInvalid', 'Computer is not enrolled')
  const isCurrent = current.instanceId === request.instanceId && current.daemonEndpoint === endpoint
  if (isCurrent && skipHealthWhenCurrent) {
    if (current.platform === request.platform && current.arch === request.arch) return
    await persistRegistration(ctx, request, endpoint, current)
    return
  }
  const anotherInstanceIsRegistered =
    current.instanceId !== null && current.instanceId !== request.instanceId
  if (anotherInstanceIsRegistered && (await currentDaemonIsHealthy(ctx, current)))
    throw new RpcError('DaemonInstanceSuperseded', 'Another Daemon instance is still current')
  await verifyCandidate(ctx, request, endpoint, current.computerToken)
  await persistRegistration(ctx, request, endpoint, current)
}

export function registerDaemon(ctx: HandlerCtx, request: DaemonRegistration) {
  return applyRegistration(ctx, request, false)
}

export function ensureHeartbeatRegistration(ctx: HandlerCtx, request: DaemonRegistration) {
  return applyRegistration(ctx, request, true)
}
