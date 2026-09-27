import { and, desc, eq, inArray, isNull } from 'drizzle-orm'
import { z } from 'zod'
import {
  IdSchema,
  NameSchema,
  objectNotFound as nf,
  parse,
  type Register,
  sql,
  stamp,
} from './business-shared.js'
import { collections, repos } from './db/schema.js'
import { requireRepoReadActor } from './repo-visibility.js'
import { RpcError, type RpcHandler } from './rpc.js'

async function assertRepos(db: ReturnType<typeof sql>, ids: number[]) {
  const unique = [...new Set(ids)]
  if (unique.length === 0) return unique
  const existing = await db
    .select({ id: repos.id })
    .from(repos)
    .where(and(inArray(repos.id, unique), isNull(repos.deletedAt)))
  const found = new Set(existing.map((row) => row.id))
  for (const id of unique) if (!found.has(id)) nf('repo', id)
  return unique
}

/** 出站投影：清单对外字段集固定，不暴露 ownerUserId。 */
function collectionRow(row: typeof collections.$inferSelect) {
  return {
    id: row.id,
    name: row.name,
    repoIds: row.repoIds,
    order: row.order,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  }
}

/** 存在但非 owner：403（不伪装 404，沿用 S2a 既定标准）。 */
function collectionPermissionDenied(): never {
  throw new RpcError('PermissionDenied', '你没有访问该清单的权限')
}

/** 先判存在（不存在→404），再判 owner（非本人→403），最后组装活跃 repo。 */
async function collection(db: ReturnType<typeof sql>, ownerUserId: number, id: number) {
  const [row] = await db.select().from(collections).where(eq(collections.id, id)).limit(1)
  if (!row) nf('collection', id)
  if (Number(row.ownerUserId) !== ownerUserId) collectionPermissionDenied()
  const active =
    row.repoIds.length === 0
      ? []
      : await db
          .select({ id: repos.id })
          .from(repos)
          .where(and(inArray(repos.id, row.repoIds), isNull(repos.deletedAt)))
  return collectionRow({ ...row, repoIds: active.map((item) => item.id) })
}

const collectionCreate: RpcHandler = async (ctx, raw) => {
  const p = parse(
    z.object({
      name: NameSchema,
      repoIds: z.array(IdSchema).optional(),
      order: z.number().int().optional(),
    }),
    raw,
  )
  const actor = await requireRepoReadActor(ctx)
  const db = sql(ctx)
  const repoIds = await assertRepos(db, p.repoIds ?? [])
  const time = stamp()
  const [created] = await db
    .insert(collections)
    .values({
      ownerUserId: actor.userId,
      name: p.name,
      repoIds,
      order: p.order ?? 0,
      createdAt: time,
      updatedAt: time,
    })
    .returning()
  if (!created) throw new Error('Collection insert returned no row')
  return collectionRow(created)
}

const collectionList: RpcHandler = async (ctx, raw) => {
  parse(z.object({}).strict(), raw)
  const actor = await requireRepoReadActor(ctx)
  const db = sql(ctx)
  const rows = await db
    .select()
    .from(collections)
    .where(eq(collections.ownerUserId, actor.userId))
    .orderBy(desc(collections.order), desc(collections.createdAt))
  const repoIds = [...new Set(rows.flatMap((row) => row.repoIds))]
  const active =
    repoIds.length === 0
      ? []
      : await db
          .select({ id: repos.id })
          .from(repos)
          .where(and(inArray(repos.id, repoIds), isNull(repos.deletedAt)))
  const activeIds = new Set(active.map((row) => row.id))
  return {
    items: rows.map((row) =>
      collectionRow({ ...row, repoIds: row.repoIds.filter((repoId) => activeIds.has(repoId)) }),
    ),
  }
}

const collectionGet: RpcHandler = async (ctx, raw) => {
  const p = parse(z.object({ id: IdSchema }), raw)
  const actor = await requireRepoReadActor(ctx)
  return collection(sql(ctx), actor.userId, p.id)
}

const collectionUpdate: RpcHandler = async (ctx, raw) => {
  const p = parse(
    z.object({
      id: IdSchema,
      name: NameSchema.optional(),
      repoIds: z.array(IdSchema).optional(),
      order: z.number().int().optional(),
    }),
    raw,
  )
  const actor = await requireRepoReadActor(ctx)
  const db = sql(ctx)
  await collection(db, actor.userId, p.id)
  const repoIds = p.repoIds === undefined ? undefined : await assertRepos(db, p.repoIds)
  const [updated] = await db
    .update(collections)
    .set({
      ...(p.name !== undefined ? { name: p.name } : {}),
      ...(repoIds !== undefined ? { repoIds } : {}),
      ...(p.order !== undefined ? { order: p.order } : {}),
      updatedAt: stamp(),
    })
    .where(eq(collections.id, p.id))
    .returning()
  return collectionRow(updated ?? nf('collection', p.id))
}

const collectionDelete: RpcHandler = async (ctx, raw) => {
  const p = parse(z.object({ id: IdSchema }), raw)
  const actor = await requireRepoReadActor(ctx)
  const db = sql(ctx)
  await collection(db, actor.userId, p.id)
  await db.delete(collections).where(eq(collections.id, p.id))
  return { deleted: true }
}

export function registerCollectionRoutes(register: Register) {
  for (const [method, handler] of Object.entries({
    'collection/create': collectionCreate,
    'collection/list': collectionList,
    'collection/get': collectionGet,
    'collection/update': collectionUpdate,
    'collection/delete': collectionDelete,
  }))
    register(method, handler)
}
