import type Database from 'better-sqlite3'
import { z } from 'zod'
import {
  stringArray as arr,
  getRow as get,
  objectNotFound as nf,
  parse,
  type Register,
  sql,
  stamp,
} from './business-shared.js'
import type { RpcHandler } from './rpc.js'

const collectionCreate: RpcHandler = async (ctx, raw) => {
  const p = parse(
      z.object({
        name: z.string().min(1),
        repoIds: z.array(z.string()).optional(),
        order: z.number().int().optional(),
      }),
      raw,
    ),
    db = sql(ctx)
  for (const id of new Set(p.repoIds ?? [])) if (!get(db, 'repos', id)) nf('repo', id)
  const t = stamp(),
    r = db
      .prepare(
        'INSERT INTO collections(name,repoIds,"order",createdAt,updatedAt) VALUES(?,?,?,?,?)',
      )
      .run(p.name, JSON.stringify([...new Set(p.repoIds ?? [])]), p.order ?? 0, t, t)
  return collection(db, Number(r.lastInsertRowid))
}
function collection(db: Database.Database, id: number) {
  const r = db.prepare('SELECT * FROM collections WHERE id=?').get(id) as
    | Record<string, unknown>
    | undefined
  if (!r) nf('collection', String(id))
  return {
    id: Number(r.id),
    name: String(r.name),
    repoIds: arr(r.repoIds),
    order: Number(r.order),
    createdAt: Number(r.createdAt),
    updatedAt: Number(r.updatedAt),
  }
}
const collectionList: RpcHandler = async (ctx, raw) => {
  parse(z.object({}).strict(), raw)
  return {
    items: (
      sql(ctx)
        .prepare('SELECT * FROM collections ORDER BY "order" DESC,createdAt DESC')
        .all() as Record<string, unknown>[]
    ).map((r) => ({
      id: Number(r.id),
      name: String(r.name),
      repoIds: arr(r.repoIds),
      order: Number(r.order),
      createdAt: Number(r.createdAt),
      updatedAt: Number(r.updatedAt),
    })),
  }
}
const collectionGet: RpcHandler = async (ctx, raw) =>
  collection(sql(ctx), parse(z.object({ id: z.number().int() }), raw).id)
const collectionUpdate: RpcHandler = async (ctx, raw) => {
  const p = parse(
      z.object({
        id: z.number().int(),
        name: z.string().min(1).optional(),
        repoIds: z.array(z.string()).optional(),
        order: z.number().int().optional(),
      }),
      raw,
    ),
    db = sql(ctx)
  collection(db, p.id)
  for (const id of new Set(p.repoIds ?? [])) if (!get(db, 'repos', id)) nf('repo', id)
  db.prepare(
    'UPDATE collections SET name=COALESCE(?,name),repoIds=COALESCE(?,repoIds),"order"=COALESCE(?,"order"),updatedAt=? WHERE id=?',
  ).run(
    p.name ?? null,
    p.repoIds ? JSON.stringify([...new Set(p.repoIds)]) : null,
    p.order ?? null,
    stamp(),
    p.id,
  )
  return collection(db, p.id)
}
const collectionDelete: RpcHandler = async (ctx, raw) => {
  const p = parse(z.object({ id: z.number().int() }), raw),
    db = sql(ctx)
  collection(db, p.id)
  db.prepare('DELETE FROM collections WHERE id=?').run(p.id)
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
