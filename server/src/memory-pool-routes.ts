import { and, asc, eq, inArray, isNull } from 'drizzle-orm'
import { z } from 'zod'
import { IdSchema, NameSchema, objectNotFound, parse, sql, stamp } from './business-shared.js'
import { agents, memories, memoryPools } from './db/schema.js'
import { mapPostgresError } from './postgres-errors.js'
import { RpcError, type RpcHandler } from './rpc.js'

const human = { authorType: z.literal('human') }

function activePoolWhere(id: number) {
  return and(eq(memoryPools.id, id), isNull(memoryPools.deletedAt))
}

const list: RpcHandler = async (ctx, raw) => {
  parse(z.object(human).strict(), raw)
  return {
    items: await sql(ctx)
      .select()
      .from(memoryPools)
      .where(isNull(memoryPools.deletedAt))
      .orderBy(asc(memoryPools.name), asc(memoryPools.id)),
  }
}

const get: RpcHandler = async (ctx, raw) => {
  const p = parse(z.object({ ...human, id: IdSchema }).strict(), raw)
  const [pool] = await sql(ctx).select().from(memoryPools).where(activePoolWhere(p.id)).limit(1)
  return pool ?? objectNotFound('memoryPool', p.id)
}

const create: RpcHandler = async (ctx, raw) => {
  const p = parse(z.object({ ...human, name: NameSchema }).strict(), raw)
  const time = stamp()
  try {
    const [pool] = await sql(ctx)
      .insert(memoryPools)
      .values({ name: p.name, createdAt: time, updatedAt: time })
      .returning()
    if (!pool) throw new Error('Memory Pool insert returned no row')
    return pool
  } catch (error) {
    throw mapPostgresError(error)
  }
}

const rename: RpcHandler = async (ctx, raw) => {
  const p = parse(z.object({ ...human, id: IdSchema, name: NameSchema }).strict(), raw)
  try {
    const [pool] = await sql(ctx)
      .update(memoryPools)
      .set({ name: p.name, updatedAt: stamp() })
      .where(activePoolWhere(p.id))
      .returning()
    return pool ?? objectNotFound('memoryPool', p.id)
  } catch (error) {
    throw mapPostgresError(error)
  }
}

const bind: RpcHandler = async (ctx, raw) => {
  const p = parse(z.object({ ...human, agentId: IdSchema, memoryPoolId: IdSchema }).strict(), raw)
  return sql(ctx).transaction(async (tx) => {
    const [pool] = await tx
      .select({ id: memoryPools.id })
      .from(memoryPools)
      .where(activePoolWhere(p.memoryPoolId))
      .limit(1)
      .for('share')
    if (!pool) objectNotFound('memoryPool', p.memoryPoolId)
    const [agent] = await tx
      .update(agents)
      .set({ memoryPoolId: p.memoryPoolId, updatedAt: stamp() })
      .where(eq(agents.id, p.agentId))
      .returning()
    return agent ?? objectNotFound('agent', p.agentId)
  })
}

const merge: RpcHandler = async (ctx, raw) => {
  const p = parse(
    z
      .object({ ...human, sourcePoolId: IdSchema, targetPoolId: IdSchema })
      .strict()
      .refine((value) => value.sourcePoolId !== value.targetPoolId, {
        message: 'source 与 target 不能相同',
      }),
    raw,
  )
  try {
    return await sql(ctx).transaction(async (tx) => {
      const locked = await tx
        .select()
        .from(memoryPools)
        .where(inArray(memoryPools.id, [p.sourcePoolId, p.targetPoolId]))
        .orderBy(asc(memoryPools.id))
        .for('update')
      const source = locked.find((pool) => pool.id === p.sourcePoolId)
      const target = locked.find((pool) => pool.id === p.targetPoolId)
      if (!source) objectNotFound('memoryPool', p.sourcePoolId)
      if (!target) objectNotFound('memoryPool', p.targetPoolId)
      if (source.deletedAt !== null || source.mergedIntoPoolId !== null)
        throw new RpcError('InvalidParams', 'source Memory Pool 已被合并')
      if (target.deletedAt !== null || target.mergedIntoPoolId !== null)
        throw new RpcError('InvalidParams', 'target Memory Pool 已被合并')

      const time = stamp()
      await tx
        .update(memories)
        .set({ memoryPoolId: target.id })
        .where(eq(memories.memoryPoolId, source.id))
      await tx
        .update(agents)
        .set({ memoryPoolId: target.id, updatedAt: time })
        .where(eq(agents.memoryPoolId, source.id))
      const [deletedSource] = await tx
        .update(memoryPools)
        .set({ mergedIntoPoolId: target.id, deletedAt: time, updatedAt: time })
        .where(eq(memoryPools.id, source.id))
        .returning()
      const [updatedTarget] = await tx
        .update(memoryPools)
        .set({ updatedAt: time })
        .where(eq(memoryPools.id, target.id))
        .returning()
      if (!deletedSource || !updatedTarget) throw new Error('Memory Pool merge update failed')
      return { source: deletedSource, target: updatedTarget }
    })
  } catch (error) {
    throw mapPostgresError(error)
  }
}

export function registerMemoryPoolRoutes(register: (method: string, handler: RpcHandler) => void) {
  for (const [method, handler] of Object.entries({
    'memoryPool/list': list,
    'memoryPool/get': get,
    'memoryPool/create': create,
    'memoryPool/rename': rename,
    'memoryPool/bind': bind,
    'memoryPool/merge': merge,
  }))
    register(method, handler)
}
