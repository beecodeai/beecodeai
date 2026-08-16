import type Database from 'better-sqlite3'
import { z } from 'zod'
import {
  getRow as get,
  IdSchema,
  NameSchema,
  objectNotFound as nf,
  parse,
  type Register,
  sql,
  stamp,
} from './business-shared.js'
import { RpcError, type RpcHandler } from './rpc.js'
import { mapSqliteError } from './sqlite-errors.js'

const MAX_FILES = 32
const MAX_FILE_BYTES = 100 * 1024
const MAX_ENV_TEXT_BYTES = 100 * 1024
const FILE_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/

type FileWrite = {
  name: string
  content: string
  contentEncoding: 'utf8' | 'base64'
  sizeBytes: number
}

const credentialSchema = {
  name: NameSchema.optional(),
  description: z.string().optional(),
  instructions: z.string().optional(),
  envText: z.string().optional(),
  files: z
    .array(
      z.object({
        name: z.string().min(1),
        content: z.string(),
        contentEncoding: z.enum(['utf8', 'base64']),
      }),
    )
    .optional(),
}

function validateEnvText(envText: string | undefined) {
  if (envText !== undefined && Buffer.byteLength(envText, 'utf8') > MAX_ENV_TEXT_BYTES)
    throw new RpcError('InvalidParams', 'envText exceeds 100 KiB')
}

function fileWrites(
  files: Array<{ name: string; content: string; contentEncoding: 'utf8' | 'base64' }> | undefined,
): FileWrite[] | undefined {
  if (files === undefined) return undefined
  if (files.length > MAX_FILES) throw new RpcError('InvalidParams', 'Too many Credential files')
  const names = new Set<string>()
  return files.map((file) => {
    if (!FILE_NAME.test(file.name))
      throw new RpcError('InvalidParams', 'Invalid Credential filename')
    if (names.has(file.name)) throw new RpcError('InvalidParams', 'Duplicate Credential filename')
    names.add(file.name)
    let sizeBytes: number
    if (file.contentEncoding === 'base64') {
      const decoded = Buffer.from(file.content, 'base64')
      if (decoded.toString('base64') !== file.content)
        throw new RpcError('InvalidParams', 'Invalid base64 Credential file')
      sizeBytes = decoded.length
    } else sizeBytes = Buffer.byteLength(file.content, 'utf8')
    if (sizeBytes > MAX_FILE_BYTES)
      throw new RpcError('InvalidParams', 'Credential file exceeds 100 KiB')
    return { ...file, sizeBytes }
  })
}

function fileMeta(db: Database.Database, credentialId: number) {
  return (
    db
      .prepare(
        'SELECT id,name,contentEncoding,sizeBytes,createdAt,updatedAt FROM credentialFiles WHERE credentialId=? ORDER BY name',
      )
      .all(credentialId) as Record<string, unknown>[]
  ).map((file) => ({
    id: Number(file.id),
    name: String(file.name),
    contentEncoding: String(file.contentEncoding),
    sizeBytes: Number(file.sizeBytes),
    createdAt: Number(file.createdAt),
    updatedAt: Number(file.updatedAt),
  }))
}

function credentialSummary(db: Database.Database, id: number) {
  const c = get(db, 'credentials', id)
  if (!c) nf('credential', id)
  return {
    id: Number(c.id),
    name: String(c.name),
    description: String(c.description),
    instructions: String(c.instructions),
    envConfigured: String(c.envText).length > 0,
    files: fileMeta(db, id),
    createdAt: Number(c.createdAt),
    updatedAt: Number(c.updatedAt),
  }
}

function credentialDetail(db: Database.Database, id: number) {
  const c = get(db, 'credentials', id)
  if (!c) nf('credential', id)
  return {
    id: Number(c.id),
    name: String(c.name),
    description: String(c.description),
    instructions: String(c.instructions),
    envText: String(c.envText),
    files: (
      db
        .prepare(
          'SELECT id,name,content,contentEncoding,sizeBytes,createdAt,updatedAt FROM credentialFiles WHERE credentialId=? ORDER BY name',
        )
        .all(id) as Record<string, unknown>[]
    ).map((file) => ({
      id: Number(file.id),
      name: String(file.name),
      content: String(file.content),
      contentEncoding: String(file.contentEncoding),
      sizeBytes: Number(file.sizeBytes),
      createdAt: Number(file.createdAt),
      updatedAt: Number(file.updatedAt),
    })),
    createdAt: Number(c.createdAt),
    updatedAt: Number(c.updatedAt),
  }
}

function replaceFiles(
  db: Database.Database,
  credentialId: number,
  files: FileWrite[],
  time: number,
) {
  const existing = db
    .prepare('SELECT * FROM credentialFiles WHERE credentialId=?')
    .all(credentialId) as Record<string, unknown>[]
  const byName = new Map(existing.map((file) => [String(file.name), file]))
  const keep = new Set(files.map((file) => file.name))
  for (const file of files) {
    const current = byName.get(file.name)
    if (!current) {
      db.prepare(
        'INSERT INTO credentialFiles(credentialId,name,content,contentEncoding,sizeBytes,createdAt,updatedAt) VALUES(?,?,?,?,?,?,?)',
      ).run(credentialId, file.name, file.content, file.contentEncoding, file.sizeBytes, time, time)
    } else if (
      current.content !== file.content ||
      current.contentEncoding !== file.contentEncoding
    ) {
      db.prepare(
        'UPDATE credentialFiles SET content=?,contentEncoding=?,sizeBytes=?,updatedAt=? WHERE id=?',
      ).run(file.content, file.contentEncoding, file.sizeBytes, time, current.id)
    }
  }
  for (const current of existing)
    if (!keep.has(String(current.name)))
      db.prepare('DELETE FROM credentialFiles WHERE id=?').run(current.id)
}

const credentialCreate: RpcHandler = async (ctx, raw) => {
  const p = parse(z.object({ ...credentialSchema, name: NameSchema }), raw)
  validateEnvText(p.envText)
  const files = fileWrites(p.files) ?? []
  const db = sql(ctx)
  const time = stamp()
  let credentialId = 0
  try {
    db.transaction(() => {
      credentialId = Number(
        db
          .prepare(
            'INSERT INTO credentials(name,description,instructions,envText,createdAt,updatedAt) VALUES(?,?,?,?,?,?)',
          )
          .run(p.name, p.description ?? '', p.instructions ?? '', p.envText ?? '', time, time)
          .lastInsertRowid,
      )
      replaceFiles(db, credentialId, files, time)
    })()
  } catch (error) {
    throw mapSqliteError(error)
  }
  return credentialSummary(db, credentialId)
}

const credentialList: RpcHandler = async (ctx, raw) => {
  parse(z.object({}).strict(), raw)
  const db = sql(ctx)
  const rows = db.prepare('SELECT id FROM credentials ORDER BY createdAt DESC').all() as Array<{
    id: number
  }>
  return { items: rows.map((row) => credentialSummary(db, row.id)) }
}

const credentialGet: RpcHandler = async (ctx, raw) => {
  const p = parse(z.object({ id: IdSchema }), raw)
  return credentialDetail(sql(ctx), p.id)
}

const credentialUpdate: RpcHandler = async (ctx, raw) => {
  const p = parse(z.object({ id: IdSchema, ...credentialSchema }), raw)
  if (
    p.name === undefined &&
    p.description === undefined &&
    p.instructions === undefined &&
    p.envText === undefined &&
    p.files === undefined
  )
    throw new RpcError('InvalidParams', 'Empty request body')
  validateEnvText(p.envText)
  const files = fileWrites(p.files)
  const db = sql(ctx)
  if (!get(db, 'credentials', p.id)) nf('credential', p.id)
  const time = stamp()
  db.transaction(() => {
    const keys = ['name', 'description', 'instructions', 'envText'] as const
    const sets: string[] = []
    const vals: unknown[] = []
    for (const key of keys)
      if (p[key] !== undefined) {
        sets.push(`${key}=?`)
        vals.push(p[key])
      }
    sets.push('updatedAt=?')
    vals.push(time, p.id)
    db.prepare(`UPDATE credentials SET ${sets.join(',')} WHERE id=?`).run(...vals)
    if (files !== undefined) replaceFiles(db, p.id, files, time)
  })()
  return credentialSummary(db, p.id)
}

const credentialDelete: RpcHandler = async (ctx, raw) => {
  const p = parse(z.object({ id: IdSchema }), raw)
  const db = sql(ctx)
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
