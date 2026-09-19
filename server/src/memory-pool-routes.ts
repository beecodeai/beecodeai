import {
  and,
  asc,
  count,
  sql as drizzleSql,
  eq,
  getTableColumns,
  inArray,
  isNull,
} from 'drizzle-orm'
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
      .select({
        ...getTableColumns(memoryPools),
        memoryCount: count(memories.id),
      })
      .from(memoryPools)
      .leftJoin(
        memories,
        and(eq(memories.memoryPoolId, memoryPools.id), isNull(memories.deletedAt)),
      )
      .where(isNull(memoryPools.deletedAt))
      .groupBy(memoryPools.id)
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
      .where(and(eq(agents.id, p.agentId), isNull(agents.deletedAt)))
      .returning()
    return agent ?? objectNotFound('agent', p.agentId)
  })
}

const remove: RpcHandler = async (ctx, raw) => {
  const p = parse(z.object({ ...human, id: IdSchema }).strict(), raw)
  return sql(ctx).transaction(async (tx) => {
    const time = stamp()
    const [current] = await tx
      .select()
      .from(memoryPools)
      .where(activePoolWhere(p.id))
      .limit(1)
      .for('update')
    if (!current) objectNotFound('memoryPool', p.id)
    const [pool] = await tx
      .update(memoryPools)
      .set({ name: `${current.name} #${current.id}`, deletedAt: time, updatedAt: time })
      .where(activePoolWhere(p.id))
      .returning()
    if (!pool) throw new Error('Memory Pool delete update failed')
    await tx
      .update(agents)
      .set({ memoryPoolId: null, updatedAt: time })
      .where(eq(agents.memoryPoolId, p.id))
    return pool
  })
}

const merge: RpcHandler = async (ctx, raw) => {
  const p = parse(
    z
      .object({
        ...human,
        targetPoolId: IdSchema,
        sourcePoolIds: z.array(IdSchema),
      })
      .strict(),
    raw,
  )
  try {
    return await sql(ctx).transaction(async (tx) => {
      const ids = [...new Set([p.targetPoolId, ...p.sourcePoolIds])]
      const locked = await tx
        .select()
        .from(memoryPools)
        .where(inArray(memoryPools.id, ids))
        .orderBy(asc(memoryPools.id))
        .for('update')
      const target = locked.find((pool) => pool.id === p.targetPoolId)
      if (!target) objectNotFound('memoryPool', p.targetPoolId)
      if (target.deletedAt !== null || target.mergedIntoPoolId !== null)
        throw new RpcError('InvalidParams', 'target Memory Pool 已被合并')

      const time = stamp()
      const mergedSources: (typeof memoryPools.$inferSelect)[] = []
      const sources = locked.filter(
        (pool) => pool.id !== target.id && p.sourcePoolIds.includes(pool.id),
      )
      for (const source of sources) {
        if (source.deletedAt !== null || source.mergedIntoPoolId !== null) continue
        await tx
          .update(memories)
          .set({ memoryPoolId: target.id, version: drizzleSql`${memories.version} + 1` })
          .where(eq(memories.memoryPoolId, source.id))
        await tx
          .update(agents)
          .set({ memoryPoolId: target.id, updatedAt: time })
          .where(eq(agents.memoryPoolId, source.id))
        const [deletedSource] = await tx
          .update(memoryPools)
          .set({
            name: `${source.name} #${source.id}`,
            mergedIntoPoolId: target.id,
            deletedAt: time,
            updatedAt: time,
          })
          .where(eq(memoryPools.id, source.id))
          .returning()
        if (!deletedSource) throw new Error('Memory Pool merge source update failed')
        mergedSources.push(deletedSource)
      }
      const [updatedTarget] = await tx
        .update(memoryPools)
        .set({ updatedAt: time })
        .where(eq(memoryPools.id, target.id))
        .returning()
      if (!updatedTarget) throw new Error('Memory Pool merge update failed')
      return { sources: mergedSources, target: updatedTarget }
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
    'memoryPool/delete': remove,
    'memoryPool/merge': merge,
  }))
    register(method, handler)
}
