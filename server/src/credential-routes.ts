import { and, asc, sql as dbSql, desc, eq, isNull } from 'drizzle-orm'
import { z } from 'zod'
import {
  assertRepo,
  getRow as get,
  IdSchema,
  NameSchema,
  objectNotFound as nf,
  parse,
  type Register,
  sql,
  stamp,
} from './business-shared.js'
import type { ServerOrm } from './db/database.js'
import { credentialFiles, credentials } from './db/schema.js'
import { mapPostgresError } from './postgres-errors.js'
import { RpcError, type RpcHandler } from './rpc.js'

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
type Transaction = Parameters<Parameters<ServerOrm['transaction']>[0]>[0]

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

async function fileMeta(db: ServerOrm | Transaction, credentialId: number) {
  return db
    .select({
      id: credentialFiles.id,
      name: credentialFiles.name,
      contentEncoding: credentialFiles.contentEncoding,
      sizeBytes: credentialFiles.sizeBytes,
      createdAt: credentialFiles.createdAt,
      updatedAt: credentialFiles.updatedAt,
    })
    .from(credentialFiles)
    .where(eq(credentialFiles.credentialId, credentialId))
    .orderBy(asc(credentialFiles.name))
}

async function credentialSummary(db: ServerOrm, id: number) {
  const credential = await get(db, 'credentials', id)
  if (!credential || credential.deletedAt !== null) nf('credential', id)
  return {
    id: Number(credential.id),
    name: String(credential.name),
    description: String(credential.description),
    instructions: String(credential.instructions),
    envConfigured: String(credential.envText).length > 0,
    repoId: credential.repoId === null ? null : Number(credential.repoId),
    autoMaterialize: credential.autoMaterialize === true,
    files: await fileMeta(db, id),
    createdAt: Number(credential.createdAt),
    updatedAt: Number(credential.updatedAt),
  }
}

async function credentialDetail(db: ServerOrm, id: number) {
  const credential = await get(db, 'credentials', id)
  if (!credential || credential.deletedAt !== null) nf('credential', id)
  const files = await db
    .select({
      id: credentialFiles.id,
      name: credentialFiles.name,
      content: credentialFiles.content,
      contentEncoding: credentialFiles.contentEncoding,
      sizeBytes: credentialFiles.sizeBytes,
      createdAt: credentialFiles.createdAt,
      updatedAt: credentialFiles.updatedAt,
    })
    .from(credentialFiles)
    .where(eq(credentialFiles.credentialId, id))
    .orderBy(asc(credentialFiles.name))
  return { ...credential, files }
}

async function replaceFiles(
  db: Transaction,
  credentialId: number,
  files: FileWrite[],
  time: number,
) {
  const existing = await db
    .select()
    .from(credentialFiles)
    .where(eq(credentialFiles.credentialId, credentialId))
  const byName = new Map(existing.map((file) => [file.name, file]))
  const keep = new Set(files.map((file) => file.name))
  for (const file of files) {
    const current = byName.get(file.name)
    if (!current) {
      await db.insert(credentialFiles).values({
        credentialId,
        ...file,
        createdAt: time,
        updatedAt: time,
      })
    } else if (
      current.content !== file.content ||
      current.contentEncoding !== file.contentEncoding
    ) {
      await db
        .update(credentialFiles)
        .set({
          content: file.content,
          contentEncoding: file.contentEncoding,
          sizeBytes: file.sizeBytes,
          updatedAt: time,
        })
        .where(eq(credentialFiles.id, current.id))
    }
  }
  const removeIds = existing.filter((file) => !keep.has(file.name)).map((file) => file.id)
  for (const id of removeIds) await db.delete(credentialFiles).where(eq(credentialFiles.id, id))
}

const credentialCreate: RpcHandler = async (ctx, raw) => {
  const p = parse(
    z.object({
      ...credentialSchema,
      name: NameSchema,
      repoId: IdSchema.optional(),
      autoMaterialize: z.boolean().optional(),
    }),
    raw,
  )
  validateEnvText(p.envText)
  const files = fileWrites(p.files) ?? []
  const db = sql(ctx)
  const repoId = p.repoId ?? null
  if (repoId !== null) await assertRepo(db, repoId)
  const autoMaterialize = p.autoMaterialize ?? false
  if (autoMaterialize && repoId === null)
    throw new RpcError('InvalidParams', 'autoMaterialize requires repoId')
  const time = stamp()
  let credentialId: number
  try {
    credentialId = await db.transaction(async (tx) => {
      const [created] = await tx
        .insert(credentials)
        .values({
          name: p.name,
          description: p.description ?? '',
          instructions: p.instructions ?? '',
          envText: p.envText ?? '',
          repoId,
          autoMaterialize,
          createdAt: time,
          updatedAt: time,
        })
        .returning({ id: credentials.id })
      if (!created) throw new Error('Credential insert returned no row')
      await replaceFiles(tx, created.id, files, time)
      return created.id
    })
  } catch (error) {
    throw mapPostgresError(error)
  }
  return credentialSummary(db, credentialId)
}

const credentialList: RpcHandler = async (ctx, raw) => {
  parse(z.object({}).strict(), raw)
  const db = sql(ctx)
  const rows = await db
    .select({ id: credentials.id })
    .from(credentials)
    .where(isNull(credentials.deletedAt))
    .orderBy(desc(credentials.createdAt))
  return { items: await Promise.all(rows.map((row) => credentialSummary(db, row.id))) }
}

const credentialGet: RpcHandler = async (ctx, raw) => {
  const p = parse(z.object({ id: IdSchema }), raw)
  return credentialDetail(sql(ctx), p.id)
}

const credentialUpdate: RpcHandler = async (ctx, raw) => {
  const p = parse(
    z.object({
      id: IdSchema,
      ...credentialSchema,
      repoId: IdSchema.nullable().optional(),
      autoMaterialize: z.boolean().optional(),
    }),
    raw,
  )
  if (
    p.name === undefined &&
    p.description === undefined &&
    p.instructions === undefined &&
    p.envText === undefined &&
    p.files === undefined &&
    p.repoId === undefined &&
    p.autoMaterialize === undefined
  )
    throw new RpcError('InvalidParams', 'Empty request body')
  validateEnvText(p.envText)
  const files = fileWrites(p.files)
  const db = sql(ctx)
  const current = await get(db, 'credentials', p.id)
  if (!current || current.deletedAt !== null) nf('credential', p.id)
  const currentRepoId = current.repoId === null ? null : Number(current.repoId)
  const nextRepoId = p.repoId === undefined ? currentRepoId : p.repoId
  const nextAutoMaterialize =
    p.autoMaterialize === undefined ? current.autoMaterialize === true : p.autoMaterialize
  if (p.repoId !== undefined && p.repoId !== null && p.repoId !== currentRepoId)
    await assertRepo(db, p.repoId)
  if (nextAutoMaterialize && nextRepoId === null)
    throw new RpcError('InvalidParams', 'autoMaterialize requires repoId')
  const time = stamp()
  try {
    await db.transaction(async (tx) => {
      const [updated] = await tx
        .update(credentials)
        .set({
          ...(p.name !== undefined ? { name: p.name } : {}),
          ...(p.description !== undefined ? { description: p.description } : {}),
          ...(p.instructions !== undefined ? { instructions: p.instructions } : {}),
          ...(p.envText !== undefined ? { envText: p.envText } : {}),
          ...(p.repoId !== undefined ? { repoId: p.repoId } : {}),
          ...(p.autoMaterialize !== undefined ? { autoMaterialize: p.autoMaterialize } : {}),
          updatedAt: time,
        })
        .where(and(eq(credentials.id, p.id), isNull(credentials.deletedAt)))
        .returning({ id: credentials.id })
      if (!updated) nf('credential', p.id)
      if (files !== undefined) await replaceFiles(tx, p.id, files, time)
    })
  } catch (error) {
    throw mapPostgresError(error)
  }
  return credentialSummary(db, p.id)
}

const credentialCopy: RpcHandler = async (ctx, raw) => {
  const p = parse(
    z.object({
      id: IdSchema,
      repoId: IdSchema,
      name: NameSchema,
      autoMaterialize: z.boolean().optional(),
    }),
    raw,
  )
  const db = sql(ctx)
  const source = await get(db, 'credentials', p.id)
  if (!source || source.deletedAt !== null) nf('credential', p.id)
  await assertRepo(db, p.repoId)
  const autoMaterialize = p.autoMaterialize ?? false
  const sourceFiles = await db
    .select({
      name: credentialFiles.name,
      content: credentialFiles.content,
      contentEncoding: credentialFiles.contentEncoding,
      sizeBytes: credentialFiles.sizeBytes,
    })
    .from(credentialFiles)
    .where(eq(credentialFiles.credentialId, p.id))
    .orderBy(asc(credentialFiles.name))
  const files: FileWrite[] = sourceFiles.map((file) => ({
    name: file.name,
    content: file.content,
    contentEncoding: file.contentEncoding === 'base64' ? 'base64' : 'utf8',
    sizeBytes: Number(file.sizeBytes),
  }))
  const time = stamp()
  let credentialId: number
  try {
    credentialId = await db.transaction(async (tx) => {
      const [created] = await tx
        .insert(credentials)
        .values({
          name: p.name,
          description: String(source.description),
          instructions: String(source.instructions),
          envText: String(source.envText),
          repoId: p.repoId,
          autoMaterialize,
          createdAt: time,
          updatedAt: time,
        })
        .returning({ id: credentials.id })
      if (!created) throw new Error('Credential insert returned no row')
      await replaceFiles(tx, created.id, files, time)
      return created.id
    })
  } catch (error) {
    throw mapPostgresError(error)
  }
  return credentialSummary(db, credentialId)
}

const credentialDelete: RpcHandler = async (ctx, raw) => {
  const p = parse(z.object({ id: IdSchema }), raw)
  const db = sql(ctx)
  const time = stamp()
  const deleted = await db.transaction(async (tx) => {
    const [credential] = await tx
      .update(credentials)
      .set({
        name: dbSql`${credentials.name} || ' #' || ${credentials.id}::text`,
        envText: '',
        deletedAt: time,
        updatedAt: time,
      })
      .where(and(eq(credentials.id, p.id), isNull(credentials.deletedAt)))
      .returning({ id: credentials.id })
    if (!credential) return null
    await tx
      .update(credentialFiles)
      .set({ content: '', sizeBytes: 0, updatedAt: time })
      .where(eq(credentialFiles.credentialId, p.id))
    return credential
  })
  if (!deleted) nf('credential', p.id)
  return { deleted: true }
}

export function registerCredentialRoutes(register: Register) {
  for (const [method, handler] of Object.entries({
    'credential/create': credentialCreate,
    'credential/list': credentialList,
    'credential/get': credentialGet,
    'credential/update': credentialUpdate,
    'credential/delete': credentialDelete,
    'credential/copy': credentialCopy,
  }))
    register(method, handler)
}
