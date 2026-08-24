import { and, eq, isNull } from 'drizzle-orm'
import { z } from 'zod'
import { IdSchema, stamp } from './business-shared.js'
import { computers } from './db/schema.js'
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
): Promise<void> {
  try {
    const health = await ctx.deps.daemonClient.health(
      endpoint,
      request.computerId,
      request.instanceId,
      ctx.requestId,
    )
    if (health.computerId !== request.computerId || health.instanceId !== request.instanceId)
      throw new RpcError('EndpointUnreachable', 'Daemon endpoint identity does not match')
  } catch (error) {
    if (error instanceof RpcError) throw error
    throw new RpcError('EndpointUnreachable', 'Daemon endpoint is unreachable')
  }
}

async function currentDaemonIsHealthy(
  ctx: HandlerCtx,
  current: { id: number; instanceId: string | null; daemonEndpoint: string | null },
): Promise<boolean> {
  if (current.instanceId === null || current.daemonEndpoint === null) return false
  try {
    const health = await ctx.deps.daemonClient.health(
      current.daemonEndpoint,
      current.id,
      current.instanceId,
      ctx.requestId,
    )
    return health.computerId === current.id && health.instanceId === current.instanceId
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
  const [updated] = await ctx.deps.db.orm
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
  await verifyCandidate(ctx, request, endpoint)
  await persistRegistration(ctx, request, endpoint, current)
}

export function registerDaemon(ctx: HandlerCtx, request: DaemonRegistration) {
  return applyRegistration(ctx, request, false)
}

export function ensureHeartbeatRegistration(ctx: HandlerCtx, request: DaemonRegistration) {
  return applyRegistration(ctx, request, true)
}
