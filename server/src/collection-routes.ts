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
  strict,
} from './business-shared.js'
import type { RpcHandler } from './rpc.js'

const collectionCreate: RpcHandler = async (ctx, raw) => {
  const p = parse(
      strict({
        name: z.string().min(1),
        repo_ids: z.array(z.string()).optional(),
        order: z.number().int().optional(),
      }),
      raw,
    ),
    db = sql(ctx)
  for (const id of new Set(p.repo_ids ?? [])) if (!get(db, 'repos', id)) nf('repo', id)
  const t = stamp(),
    r = db
      .prepare(
        'INSERT INTO collections(name,repo_ids,"order",created_at,updated_at) VALUES(?,?,?,?,?)',
      )
      .run(p.name, JSON.stringify([...new Set(p.repo_ids ?? [])]), p.order ?? 0, t, t)
  return collection(db, Number(r.lastInsertRowid))
}
function collection(db: Database.Database, id: number) {
  const r = db.prepare('SELECT * FROM collections WHERE id=?').get(id) as
    | Record<string, unknown>
    | undefined
  if (!r) nf('collection', String(id))
  return { ...r, repo_ids: arr(r.repo_ids) }
}
const collectionList: RpcHandler = async (ctx, raw) => {
  parse(strict({}), raw)
  return {
    collections: (
      sql(ctx).prepare('SELECT * FROM collections ORDER BY "order",id').all() as Record<
        string,
        unknown
      >[]
    ).map((r) => ({ ...r, repo_ids: arr(r.repo_ids) })),
  }
}
const collectionGet: RpcHandler = async (ctx, raw) =>
  collection(sql(ctx), parse(strict({ id: z.number().int() }), raw).id)
const collectionUpdate: RpcHandler = async (ctx, raw) => {
  const p = parse(
      strict({
        id: z.number().int(),
        name: z.string().min(1).optional(),
        repo_ids: z.array(z.string()).optional(),
        order: z.number().int().optional(),
      }),
      raw,
    ),
    db = sql(ctx)
  collection(db, p.id)
  for (const id of new Set(p.repo_ids ?? [])) if (!get(db, 'repos', id)) nf('repo', id)
  db.prepare(
    'UPDATE collections SET name=COALESCE(?,name),repo_ids=COALESCE(?,repo_ids),"order"=COALESCE(?,"order"),updated_at=? WHERE id=?',
  ).run(
    p.name ?? null,
    p.repo_ids ? JSON.stringify([...new Set(p.repo_ids)]) : null,
    p.order ?? null,
    stamp(),
    p.id,
  )
  return collection(db, p.id)
}
const collectionDelete: RpcHandler = async (ctx, raw) => {
  const p = parse(strict({ id: z.number().int() }), raw),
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
