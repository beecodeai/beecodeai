/**
 * Credentials 数据库操作 — CRUD
 *
 * slug 即主键 id，创建后不可变。
 * 硬删除。
 * env_text 存储 .env 格式密钥文本，API 返回时脱敏。
 */
import { desc, eq } from 'drizzle-orm'
import type { DrizzleDb } from './database'
import { credentials } from './schema'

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

interface CreateCredentialData {
  id: string
  name?: string
  description?: string
  instructions?: string
  env_text?: string
}

interface UpdateCredentialData {
  name?: string
  description?: string
  instructions?: string
  env_text?: string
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

export function createCredential(db: DrizzleDb, data: CreateCredentialData): CredentialRow {
  const now = Date.now()
  db.insert(credentials)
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
  const sets: Record<string, unknown> = { updatedAt: now }

  if (data.name !== undefined) sets.name = data.name
  if (data.description !== undefined) sets.description = data.description
  if (data.instructions !== undefined) sets.instructions = data.instructions
  if (data.env_text !== undefined) sets.envText = data.env_text

  db.update(credentials).set(sets).where(eq(credentials.id, id)).run()
  return getCredential(db, id)
}

export function deleteCredential(db: DrizzleDb, id: string): boolean {
  const existing = getCredential(db, id)
  if (!existing) return false
  db.delete(credentials).where(eq(credentials.id, id)).run()
  return true
}
