import { and, asc, eq, type SQL } from 'drizzle-orm'
import { z } from 'zod'
import { IdSchema, parse, type Register, stamp } from './business-shared.js'
import { recordSessionChange } from './committed-changes.js'
import { sessions } from './db/schema.js'
import { RpcError, type RpcHandler } from './rpc.js'
import type { EndReason } from './session-planner.js'

const list: RpcHandler = async (ctx, raw) => {
  const p = parse(
    z.object({
      taskId: z.number().int().positive().optional(),
      agentId: IdSchema.optional(),
      computerId: IdSchema.optional(),
      desiredState: z.enum(['active', 'ended']).optional(),
      lastStatus: z.string().optional(),
    }),
    raw,
  )
  const filters: SQL[] = []
  if (p.taskId !== undefined) filters.push(eq(sessions.taskId, p.taskId))
  if (p.agentId !== undefined) filters.push(eq(sessions.agentId, p.agentId))
  if (p.computerId !== undefined) filters.push(eq(sessions.computerId, p.computerId))
  if (p.desiredState !== undefined) filters.push(eq(sessions.desiredState, p.desiredState))
  if (p.lastStatus !== undefined) filters.push(eq(sessions.lastStatus, p.lastStatus))
  return {
    items: await ctx.deps.db.orm
      .select()
      .from(sessions)
      .where(filters.length ? and(...filters) : undefined)
      .orderBy(asc(sessions.createdAt), asc(sessions.id)),
  }
}

const get: RpcHandler = async (ctx, raw) => {
  const p = parse(z.object({ sessionId: IdSchema }), raw)
  const [row] = await ctx.deps.db.orm.select().from(sessions).where(eq(sessions.id, p.sessionId))
  if (!row) throw new RpcError('SessionNotFound', 'Session not found', { sessionId: p.sessionId })
  return row
}

const end =
  (reason: EndReason): RpcHandler =>
  async (ctx, raw) => {
    const p = parse(z.object({ sessionId: IdSchema }), raw)
    await ctx.deps.committedChanges.transaction(ctx.deps.db.orm, async (tx, changes) => {
      const [row] = await tx
        .select()
        .from(sessions)
        .where(eq(sessions.id, p.sessionId))
        .for('update')
      if (!row)
        throw new RpcError('SessionNotFound', 'Session not found', { sessionId: p.sessionId })
      const shouldUpdate =
        row.desiredState === 'active' ||
        (reason === 'abandon' &&
          row.desiredReason !== 'abandon' &&
          row.desiredReason !== 'computer_deleted')
      if (!shouldUpdate) return
      const at = stamp()
      const [updated] = await tx
        .update(sessions)
        .set({ desiredState: 'ended', desiredReason: reason, desiredEndedAt: at, updatedAt: at })
        .where(eq(sessions.id, p.sessionId))
        .returning()
      if (!updated) throw new Error('SessionUpdateFailed')
      recordSessionChange(changes, 'updated', updated)
    })
    void ctx.deps.coordinator.endSession(p.sessionId, reason as 'close' | 'abandon', ctx.requestId)
    return { accepted: true, sessionId: p.sessionId }
  }

export function registerSessionRoutes(register: Register) {
  register('session/list', list)
  register('session/get', get)
  register('session/close', end('close'))
  register('session/abandon', end('abandon'))
}
