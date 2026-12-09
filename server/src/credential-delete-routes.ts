import { eq } from 'drizzle-orm'
import { z } from 'zod'
import { recordAudit, requireAuditActor } from './audit.js'
import { IdSchema, objectNotFound, parse, sql, stamp } from './business-shared.js'
import {
  activeCredential,
  assertCanManage,
  assertNotFrozen,
  requireActor,
  scopeOf,
} from './credential-policy.js'
import { sessions } from './db/schema.js'
import { assertTaskAccess } from './resource-access.js'
import type { RpcHandler } from './rpc.js'
import { softDeleteCredentials } from './task-credentials.js'

export const credentialDelete: RpcHandler = async (ctx, raw) => {
  const p = parse(z.object({ id: IdSchema }), raw)
  const orm = sql(ctx)
  const actor = await requireActor(ctx)
  const auditActor = await requireAuditActor(ctx)
  const current = await activeCredential(orm, p.id)
  const scope = scopeOf(current)
  const ownerTaskId = scope === 'task' ? Number(current.taskId) : null
  if (ownerTaskId !== null) {
    await assertTaskAccess(orm, actor, ownerTaskId)
  } else {
    await assertCanManage(orm, actor, current)
    await assertNotFrozen(orm, actor, current)
  }
  const time = stamp()
  const deleted = await orm.transaction(async (tx) => {
    const ids = await softDeleteCredentials(tx, [p.id], time)
    if (ids.length === 0) return false
    await recordAudit(tx, {
      action: 'credential/delete',
      targetType: 'credential',
      targetId: p.id,
      targetName: String(current.name),
      actor: auditActor,
      before:
        ownerTaskId !== null
          ? { name: String(current.name), taskId: ownerTaskId }
          : {
              name: String(current.name),
              ownerUserId:
                current.ownerUserId === null || current.ownerUserId === undefined
                  ? null
                  : Number(current.ownerUserId),
              teamId:
                current.teamId === null || current.teamId === undefined
                  ? null
                  : Number(current.teamId),
            },
      sourceIp: ctx.sourceIp ?? null,
      requestId: ctx.requestId,
    })
    return true
  })
  if (!deleted) objectNotFound('credential', p.id)
  if (ownerTaskId !== null) {
    const computers = [
      ...new Set(
        (
          await orm
            .select({ computerId: sessions.computerId })
            .from(sessions)
            .where(eq(sessions.taskId, ownerTaskId))
        ).map((row) => Number(row.computerId)),
      ),
    ]
    for (const computerId of computers) {
      void ctx.deps.daemonClient
        .credentialCleanup(computerId, ownerTaskId, p.id, ctx.requestId)
        .catch((error) => {
          console.error('[credential/delete] daemon cleanup failed', {
            computerId,
            credentialId: p.id,
            error: String(error),
          })
        })
    }
  }
  return { deleted: true }
}
