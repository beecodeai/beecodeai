import type Database from 'better-sqlite3'
import { z } from 'zod'
import {
  getRow as get,
  objectNotFound as nf,
  parse,
  type Register,
  sql,
  stamp,
  strict,
} from './business-shared.js'
import { RpcError, type RpcHandler } from './rpc.js'

const credentialSchema = {
  name: z.string().optional(),
  description: z.string().optional(),
  instructions: z.string().optional(),
  envText: z.string().optional(),
  files: z
    .array(
      strict({
        name: z.string().min(1),
        content: z.string(),
        contentEncoding: z.enum(['utf8', 'base64']),
      }),
    )
    .optional(),
}
const credentialCreate: RpcHandler = async (ctx, raw) => {
  const p = parse(strict({ id: z.string().min(1), ...credentialSchema }), raw)
  const db = sql(ctx),
    t = stamp()
  const tx = db.transaction(() => {
    try {
      db.prepare('INSERT INTO credentials VALUES(?,?,?,?,?,?,?)').run(
        p.id,
        p.name ?? '',
        p.description ?? '',
        p.instructions ?? '',
        p.envText ?? '',
        t,
        t,
      )
    } catch {
      throw new RpcError('ObjectAlreadyExists', 'Credential already exists')
    }
    for (const f of p.files ?? [])
      db.prepare(
        'INSERT INTO credentialFiles(credentialId,name,content,contentEncoding,sizeBytes,createdAt,updatedAt) VALUES(?,?,?,?,?,?,?)',
      ).run(p.id, f.name, f.content, f.contentEncoding, Buffer.byteLength(f.content), t, t)
  })
  tx()
  return credentialDetail(db, p.id)
}
function credentialDetail(db: Database.Database, id: string) {
  const c = get(db, 'credentials', id)
  if (!c) nf('credential', id)
  return {
    id: String(c.id),
    name: String(c.name),
    description: String(c.description),
    instructions: String(c.instructions),
    envText: String(c.envText),
    createdAt: Number(c.createdAt),
    updatedAt: Number(c.updatedAt),
    files: (
      db
        .prepare(
          'SELECT name,content,contentEncoding,sizeBytes FROM credentialFiles WHERE credentialId=? ORDER BY name',
        )
        .all(id) as Record<string, unknown>[]
    ).map((file) => ({
      name: String(file.name),
      content: String(file.content),
      contentEncoding: String(file.contentEncoding),
      sizeBytes: Number(file.sizeBytes),
    })),
  }
}
const credentialList: RpcHandler = async (ctx, raw) => {
  parse(strict({}), raw)
  return {
    items: sql(ctx)
      .prepare(
        'SELECT id,name,description,instructions,createdAt,updatedAt FROM credentials ORDER BY id',
      )
      .all(),
  }
}
const credentialGet: RpcHandler = async (ctx, raw) => {
  const p = parse(strict({ id: z.string() }), raw)
  return credentialDetail(sql(ctx), p.id)
}
const credentialUpdate: RpcHandler = async (ctx, raw) => {
  const p = parse(strict({ id: z.string(), ...credentialSchema }), raw)
  const db = sql(ctx)
  if (!get(db, 'credentials', p.id)) nf('credential', p.id)
  const tx = db.transaction(() => {
    const keys = ['name', 'description', 'instructions', 'envText'] as const,
      sets: string[] = [],
      vals: unknown[] = []
    for (const k of keys)
      if (p[k] !== undefined) {
        sets.push(`${k}=?`)
        vals.push(p[k])
      }
    sets.push('updatedAt=?')
    vals.push(stamp(), p.id)
    db.prepare(`UPDATE credentials SET ${sets.join(',')} WHERE id=?`).run(...vals)
    if (p.files) {
      db.prepare('DELETE FROM credentialFiles WHERE credentialId=?').run(p.id)
      for (const f of p.files)
        db.prepare(
          'INSERT INTO credentialFiles(credentialId,name,content,contentEncoding,sizeBytes,createdAt,updatedAt) VALUES(?,?,?,?,?,?,?)',
        ).run(
          p.id,
          f.name,
          f.content,
          f.contentEncoding,
          Buffer.byteLength(f.content),
          stamp(),
          stamp(),
        )
    }
  })
  tx()
  return credentialDetail(db, p.id)
}
const credentialDelete: RpcHandler = async (ctx, raw) => {
  const p = parse(strict({ id: z.string() }), raw),
    db = sql(ctx)
  if (!get(db, 'credentials', p.id)) nf('credential', p.id)
  const used = db
    .prepare(
      `SELECT 1 FROM repos WHERE EXISTS(SELECT 1 FROM json_each(credentialIds) WHERE value=?) UNION ALL SELECT 1 FROM tasks WHERE EXISTS(SELECT 1 FROM json_each(credentialIds) WHERE value=?) LIMIT 1`,
    )
    .get(p.id, p.id)
  if (used) throw new RpcError('ObjectInUse', 'Credential is in use')
  db.transaction(() => {
    db.prepare('DELETE FROM credentialFiles WHERE credentialId=?').run(p.id)
    db.prepare('DELETE FROM credentials WHERE id=?').run(p.id)
  })()
  return { deleted: true }
}

export function registerCredentialRoutes(register: Register) {
  for (const [method, handler] of Object.entries({
    'credential/create': credentialCreate,
    'credential/list': credentialList,
    'credential/get': credentialGet,
    'credential/update': credentialUpdate,
    'credential/delete': credentialDelete,
  }))
    register(method, handler)
}
