/**
 * Agents 数据库操作 — CRUD + 硬删除
 *
 * slug 即主键 id，创建后不可变。
 * Agent 删除为硬删除，工位目录由上层管理。
 */
import { asc, eq, sql } from 'drizzle-orm'
import type { DrizzleDb } from './database'
import { agentMemories, agents } from './schema'

/** slug 正则：字母数字开头结尾，中间可有点/下划线/连字符，1-64 字符 */
export const SLUG_RE = /^[a-zA-Z0-9]([a-zA-Z0-9._-]*[a-zA-Z0-9])?$/

export interface AgentRow {
  id: string
  display_name: string
  provider_id: string
  /** Runtime 内置模型名称，空字符串表示未选择 */
  builtin_model: string
  description: string
  /** Runtime 类型: 'claude' | 'codex' | 'opencode' | 'codebuddy' | 'acp' */
  runtime_type: string
  message_delivery_mode: 'external' | null
  message_delivery_script: string | null
  order: number | null
  created_at: number
  updated_at: number
}

/** 将 drizzle 查询结果映射为 AgentRow（snake_case） */
function toAgentRow(row: {
  id: string
  displayName: string
  providerId: string
  builtinModel: string
  description: string
  runtimeType: string
  messageDeliveryMode: string | null
  messageDeliveryScript: string | null
  order: number | null
  createdAt: number
  updatedAt: number
}): AgentRow {
  return {
    id: row.id,
    display_name: row.displayName,
    provider_id: row.providerId,
    builtin_model: row.builtinModel,
    description: row.description,
    runtime_type: row.runtimeType,
    message_delivery_mode: row.messageDeliveryMode === 'external' ? 'external' : null,
    message_delivery_script: row.messageDeliveryScript,
    order: row.order,
    created_at: row.createdAt,
    updated_at: row.updatedAt,
  }
}

/** slug 校验 */
export function validateSlug(slug: string): string | null {
  if (slug === '.' || slug === '..') return '标识符不能为 "." 或 ".."'
  if (slug.startsWith('.')) return '标识符不能以点开头'
  if (slug.endsWith('.')) return '标识符不能以点结尾'
  if (!SLUG_RE.test(slug))
    return '标识符仅支持字母、数字、点、下划线、连字符，1-64 个字符，首尾须为字母或数字'
  return null
}

function getAgentById(db: DrizzleDb, id: string): AgentRow | undefined {
  const row = db.select().from(agents).where(eq(agents.id, id)).get()
  return row ? toAgentRow(row) : undefined
}

export function listAgents(db: DrizzleDb): AgentRow[] {
  const rows = db
    .select()
    .from(agents)
    .orderBy(
      // NULL order 排最后，同 order 按 ID 字母排序
      sql`CASE WHEN ${agents.order} IS NULL THEN 1 ELSE 0 END`,
      asc(agents.order),
      asc(agents.id),
    )
    .all()
  return rows.map(toAgentRow)
}

export function getAgent(db: DrizzleDb, id: string): AgentRow | undefined {
  const row = db.select().from(agents).where(eq(agents.id, id)).get()
  return row ? toAgentRow(row) : undefined
}

/** 批量按 ID 查询 Agent，用于替代 N+1 逐个查询 */
export function listAgentsByIds(db: DrizzleDb, ids: string[]): AgentRow[] {
  if (ids.length === 0) return []
  const rows = db
    .select()
    .from(agents)
    .where(
      sql`${agents.id} IN (${sql.join(
        ids.map((id) => sql`${id}`),
        sql`, `,
      )})`,
    )
    .all()
  return rows.map(toAgentRow)
}

interface CreateAgentData {
  id: string
  display_name?: string
  provider_id?: string
  builtin_model?: string
  description?: string
  /** Runtime 类型，默认 'claude'。创建后不可修改 */
  runtime_type?: string
  message_delivery_mode?: 'external' | null
  message_delivery_script?: string | null
  order?: number | null
}

export function createAgent(db: DrizzleDb, data: CreateAgentData): AgentRow {
  const now = Date.now()
  db.insert(agents)
    .values({
      id: data.id,
      displayName: data.display_name ?? '',
      providerId: data.provider_id ?? '',
      builtinModel: data.builtin_model ?? '',
      description: data.description ?? '',
      runtimeType: data.runtime_type ?? 'claude',
      messageDeliveryMode: data.message_delivery_mode ?? null,
      messageDeliveryScript: data.message_delivery_script ?? null,
      order: data.order ?? null,
      createdAt: now,
      updatedAt: now,
    })
    .run()
  return getAgentById(db, data.id)!
}

/** runtime_type 创建后不可修改，故不在此接口中 */
interface UpdateAgentData {
  display_name?: string
  provider_id?: string
  builtin_model?: string
  description?: string
  message_delivery_script?: string
  order?: number | null
}

export function updateAgent(
  db: DrizzleDb,
  id: string,
  data: UpdateAgentData,
): AgentRow | undefined {
  const existing = db.select().from(agents).where(eq(agents.id, id)).get()
  if (!existing) return undefined

  const now = Date.now()
  const sets: Record<string, unknown> = { updatedAt: now }

  if (data.display_name !== undefined) sets.displayName = data.display_name
  if (data.provider_id !== undefined) sets.providerId = data.provider_id
  if (data.builtin_model !== undefined) sets.builtinModel = data.builtin_model
  if (data.description !== undefined) sets.description = data.description
  if (data.message_delivery_script !== undefined) {
    sets.messageDeliveryScript = data.message_delivery_script
  }
  if (data.order !== undefined) sets.order = data.order

  db.update(agents).set(sets).where(eq(agents.id, id)).run()
  return getAgentById(db, id)
}

export function deleteAgent(db: DrizzleDb, id: string): boolean {
  const existing = db.select().from(agents).where(eq(agents.id, id)).get()
  if (!existing) return false

  db.transaction((tx) => {
    const txdb = tx as unknown as DrizzleDb
    txdb.delete(agentMemories).where(eq(agentMemories.agentId, id)).run()
    txdb.delete(agents).where(eq(agents.id, id)).run()
  })
  return true
}
