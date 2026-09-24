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
import { requireRepoReadActor, visibleRepoIds } from './repo-visibility.js'
import type { RpcHandler } from './rpc.js'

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

async function collection(db: ReturnType<typeof sql>, id: number) {
  const [row] = await db.select().from(collections).where(eq(collections.id, id)).limit(1)
  if (!row) nf('collection', id)
  const active =
    row.repoIds.length === 0
      ? []
      : await db
          .select({ id: repos.id })
          .from(repos)
          .where(and(inArray(repos.id, row.repoIds), isNull(repos.deletedAt)))
  return { ...row, repoIds: active.map((item) => item.id) }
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
  const db = sql(ctx)
  const repoIds = await assertRepos(db, p.repoIds ?? [])
  const time = stamp()
  const [created] = await db
    .insert(collections)
    .values({ name: p.name, repoIds, order: p.order ?? 0, createdAt: time, updatedAt: time })
    .returning()
  if (!created) throw new Error('Collection insert returned no row')
  return created
}

const collectionList: RpcHandler = async (ctx, raw) => {
  parse(z.object({}).strict(), raw)
  const actor = await requireRepoReadActor(ctx)
  const visible = await visibleRepoIds(sql(ctx), actor)
  const rows = await sql(ctx)
    .select()
    .from(collections)
    .orderBy(desc(collections.order), desc(collections.createdAt))
  const repoIds = [...new Set(rows.flatMap((row) => row.repoIds))]
  const active =
    repoIds.length === 0
      ? []
      : await sql(ctx)
          .select({ id: repos.id })
          .from(repos)
          .where(and(inArray(repos.id, repoIds), isNull(repos.deletedAt)))
  const activeIds = new Set(active.map((row) => row.id))
  return {
    items: rows.map((row) => ({
      ...row,
      repoIds: row.repoIds.filter((repoId) => activeIds.has(repoId) && visible.has(repoId)),
    })),
  }
}

const collectionGet: RpcHandler = async (ctx, raw) => {
  const row = await collection(sql(ctx), parse(z.object({ id: IdSchema }), raw).id)
  const actor = await requireRepoReadActor(ctx)
  const visible = await visibleRepoIds(sql(ctx), actor)
  return { ...row, repoIds: row.repoIds.filter((repoId) => visible.has(repoId)) }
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
  const db = sql(ctx)
  await collection(db, p.id)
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
  return updated ?? nf('collection', p.id)
}

const collectionDelete: RpcHandler = async (ctx, raw) => {
  const p = parse(z.object({ id: IdSchema }), raw)
  const db = sql(ctx)
  await collection(db, p.id)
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
