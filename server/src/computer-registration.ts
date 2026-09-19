import { and, eq, inArray, isNull } from 'drizzle-orm'
import { z } from 'zod'
import { IdSchema, stamp } from './business-shared.js'
import { recordSessionChange } from './committed-changes.js'
import { computers, sessions } from './db/schema.js'
import { type HandlerCtx, RpcError } from './rpc.js'

/**
 * 心跳只上报状态并刷新 lastSeenAt/身份；注册（instanceId 落库）由反向隧道的就绪握手完成，
 * 不再回连 daemonEndpoint，也不再有 daemonUrl。
 */
export const DaemonHeartbeatRegistrationSchema = z.object({
  computerId: IdSchema,
  instanceId: z.string().min(1).max(200),
  platform: z.string().min(1).max(50),
  arch: z.string().min(1).max(50),
})
export type DaemonHeartbeatRegistration = z.infer<typeof DaemonHeartbeatRegistrationSchema>

export async function ensureHeartbeatRegistration(
  ctx: HandlerCtx,
  request: DaemonHeartbeatRegistration,
): Promise<void> {
  const at = stamp()
  const [current] = await ctx.deps.db.orm
    .select({
      id: computers.id,
      instanceId: computers.instanceId,
      deletedAt: computers.deletedAt,
    })
    .from(computers)
    .where(eq(computers.id, request.computerId))
    .limit(1)
  if (!current)
    throw new RpcError('ComputerNotFound', 'Computer not found', { computerId: request.computerId })
  if (current.deletedAt !== null)
    throw new RpcError('ComputerDeleted', 'Computer is deleted', {
      computerId: request.computerId,
    })
  const instanceChanged = current.instanceId !== null && current.instanceId !== request.instanceId
  await ctx.deps.committedChanges.transaction(ctx.deps.db.orm, async (tx, changes) => {
    const [updated] = await tx
      .update(computers)
      .set({
        instanceId: request.instanceId,
        platform: request.platform,
        arch: request.arch,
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
        ),
      )
      .returning({ id: computers.id })
    if (!updated)
      throw new RpcError(
        'DaemonRegistrationConflict',
        'Computer registration changed while instance identity was checked',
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
}
