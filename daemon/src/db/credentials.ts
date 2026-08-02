/**
 * Credentials 数据库操作 — CRUD + 文件集合
 *
 * slug 即主键 id，创建后不可变。
 * 硬删除。
 * env_text 存储 .env 格式密钥文本。
 * credential_files 是 Credential 的从属文件集合：
 * - name 是 Credential 内文件的业务身份（唯一）
 * - content 统一 TEXT（utf8 文本或规范 base64），size_bytes 由服务端计算
 * - 写接口按 name 快照替换：删除缺失名、同名 upsert（内容未变保留原 updated_at）
 * - 不使用物理外键，删除 Credential 时同事务显式删除子行
 */
import { desc, eq } from 'drizzle-orm'
import type { CredentialContentEncoding } from '../utils/credential-files'
import type { DrizzleDb } from './database'
import { credentialFiles, credentials } from './schema'

export interface CredentialRow {
  id: string
  name: string
  description: string
  instructions: string
  env_text: string
  created_at: number
  updated_at: number
}

type CredentialDbRow = {
  id: string
  name: string
  description: string
  instructions: string
  envText: string
  createdAt: number
  updatedAt: number
}

type CredentialFileDbRow = {
  id: number
  credentialId: string
  name: string
  content: string
  contentEncoding: string
  sizeBytes: number
  createdAt: number
  updatedAt: number
}

function toRow(row: CredentialDbRow): CredentialRow {
  return {
    id: row.id,
    name: row.name,
    description: row.description,
    instructions: row.instructions,
    env_text: row.envText,
    created_at: row.createdAt,
    updated_at: row.updatedAt,
  }
}

function toFileRow(row: CredentialFileDbRow): CredentialFileRow {
  return {
    id: row.id,
    credential_id: row.credentialId,
    name: row.name,
    content: row.content,
    content_encoding: row.contentEncoding as CredentialContentEncoding,
    size_bytes: row.sizeBytes,
    created_at: row.createdAt,
    updated_at: row.updatedAt,
  }
}

function toFileMeta(row: Omit<CredentialFileDbRow, 'content'>): CredentialFileMeta {
  return {
    id: row.id,
    credential_id: row.credentialId,
    name: row.name,
    content_encoding: row.contentEncoding as CredentialContentEncoding,
    size_bytes: row.sizeBytes,
    created_at: row.createdAt,
    updated_at: row.updatedAt,
  }
}

/** 文件完整行（含 secret content），仅供私有查询/物化使用 */
export interface CredentialFileRow {
  id: number
  credential_id: string
  name: string
  content: string
  content_encoding: CredentialContentEncoding
  size_bytes: number
  created_at: number
  updated_at: number
}

/** 文件公开元数据，不含 content */
export interface CredentialFileMeta {
  id: number
  credential_id: string
  name: string
  content_encoding: CredentialContentEncoding
  size_bytes: number
  created_at: number
  updated_at: number
}

/** 文件写输入：name 为业务身份，sizeBytes 由调用方（handler）计算传入 */
export interface CredentialFileWrite {
  name: string
  content: string
  contentEncoding: CredentialContentEncoding
  sizeBytes: number
}

export interface CreateCredentialData {
  id: string
  name?: string
  description?: string
  instructions?: string
  env_text?: string
  files?: CredentialFileWrite[]
}

export interface UpdateCredentialData {
  name?: string
  description?: string
  instructions?: string
  env_text?: string
  /** undefined=文件不变，[]=清空，非空=完整快照 */
  files?: CredentialFileWrite[]
}

export function listCredentials(db: DrizzleDb): CredentialRow[] {
  const rows = db
    .select()
    .from(credentials)
    .orderBy(desc(credentials.createdAt))
    .all() as CredentialDbRow[]
  return rows.map(toRow)
}

export function getCredential(db: DrizzleDb, id: string): CredentialRow | undefined {
  const row = db.select().from(credentials).where(eq(credentials.id, id)).get() as
    | CredentialDbRow
    | undefined
  return row ? toRow(row) : undefined
}

/** 该 Credential 的全部文件（含 secret content），仅供私有查询/物化使用 */
export function listCredentialFiles(db: DrizzleDb, credentialId: string): CredentialFileRow[] {
  const rows = db
    .select()
    .from(credentialFiles)
    .where(eq(credentialFiles.credentialId, credentialId))
    .orderBy(credentialFiles.name)
    .all() as CredentialFileDbRow[]
  return rows.map(toFileRow)
}

/** 该 Credential 的文件元数据（不含 content），供公开 API 使用 */
export function listCredentialFileMeta(db: DrizzleDb, credentialId: string): CredentialFileMeta[] {
  // 显式列投影：不读取 content（secret），避免 list/prompt 把敏感内容读入内存
  const rows = db
    .select({
      id: credentialFiles.id,
      credentialId: credentialFiles.credentialId,
      name: credentialFiles.name,
      contentEncoding: credentialFiles.contentEncoding,
      sizeBytes: credentialFiles.sizeBytes,
      createdAt: credentialFiles.createdAt,
      updatedAt: credentialFiles.updatedAt,
    })
    .from(credentialFiles)
    .where(eq(credentialFiles.credentialId, credentialId))
    .orderBy(credentialFiles.name)
    .all() as unknown as Array<Omit<CredentialFileDbRow, 'content'>>
  return rows.map(toFileMeta)
}

/**
 * 按 name 快照替换该 Credential 的文件集合。
 *
 * - 快照中存在的 name：内容/编码未变则跳过（保留原 updated_at），变化则更新
 * - 快照中不存在的 name：插入
 * - 数据库已有但快照中不存在的 name：删除
 * 应在调用方事务内使用；调用方负责文件名校验与数量/大小校验。
 */
export function replaceCredentialFiles(
  db: DrizzleDb,
  credentialId: string,
  files: CredentialFileWrite[],
  updatedAt: number,
): void {
  // 快照内重复 name 是数据错误，fail-fast（handler 层校验先行，此处防御兜底）
  const seenNames = new Set<string>()
  for (const f of files) {
    if (seenNames.has(f.name)) {
      throw new Error(`[credentials] 快照内文件名重复: ${f.name}`)
    }
    seenNames.add(f.name)
  }

  const existing = db
    .select()
    .from(credentialFiles)
    .where(eq(credentialFiles.credentialId, credentialId))
    .all() as CredentialFileDbRow[]
  const existingByName = new Map(existing.map((r) => [r.name, r]))

  for (const file of files) {
    const current = existingByName.get(file.name)
    if (!current) {
      db.insert(credentialFiles)
        .values({
          credentialId,
          name: file.name,
          content: file.content,
          contentEncoding: file.contentEncoding,
          sizeBytes: file.sizeBytes,
          createdAt: updatedAt,
          updatedAt,
        })
        .run()
    } else if (
      current.content !== file.content ||
      current.contentEncoding !== file.contentEncoding
    ) {
      db.update(credentialFiles)
        .set({
          content: file.content,
          contentEncoding: file.contentEncoding,
          sizeBytes: file.sizeBytes,
          updatedAt,
        })
        .where(eq(credentialFiles.id, current.id))
        .run()
    }
  }

  const keepNames = new Set(files.map((f) => f.name))
  for (const row of existing) {
    if (!keepNames.has(row.name)) {
      db.delete(credentialFiles).where(eq(credentialFiles.id, row.id)).run()
    }
  }
}

/** 删除该 Credential 的全部文件行 */
export function deleteCredentialFiles(db: DrizzleDb, credentialId: string): void {
  db.delete(credentialFiles).where(eq(credentialFiles.credentialId, credentialId)).run()
}

export function createCredential(db: DrizzleDb, data: CreateCredentialData): CredentialRow {
  const now = Date.now()
  db.transaction((tx) => {
    const txa = tx as unknown as DrizzleDb
    txa
      .insert(credentials)
      .values({
        id: data.id,
        name: data.name ?? '',
        description: data.description ?? '',
        instructions: data.instructions ?? '',
        envText: data.env_text ?? '',
        createdAt: now,
        updatedAt: now,
      })
      .run()
    if (data.files && data.files.length > 0) {
      replaceCredentialFiles(txa, data.id, data.files, now)
    }
  })
  return getCredential(db, data.id)!
}

export function updateCredential(
  db: DrizzleDb,
  id: string,
  data: UpdateCredentialData,
): CredentialRow | undefined {
  const existing = getCredential(db, id)
  if (!existing) return undefined

  const now = Date.now()
  db.transaction((tx) => {
    const txa = tx as unknown as DrizzleDb
    const sets: Record<string, unknown> = { updatedAt: now }

    if (data.name !== undefined) sets.name = data.name
    if (data.description !== undefined) sets.description = data.description
    if (data.instructions !== undefined) sets.instructions = data.instructions
    if (data.env_text !== undefined) sets.envText = data.env_text

    txa.update(credentials).set(sets).where(eq(credentials.id, id)).run()
    if (data.files !== undefined) {
      replaceCredentialFiles(txa, id, data.files, now)
    }
  })
  return getCredential(db, id)
}

export function deleteCredential(db: DrizzleDb, id: string): boolean {
  const existing = getCredential(db, id)
  if (!existing) return false
  db.transaction((tx) => {
    const txa = tx as unknown as DrizzleDb
    txa.delete(credentialFiles).where(eq(credentialFiles.credentialId, id)).run()
    txa.delete(credentials).where(eq(credentials.id, id)).run()
  })
  return true
}
