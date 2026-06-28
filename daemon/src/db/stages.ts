/**
 * Stages 数据库操作 — CRUD + slug 校验 + JSON 字段处理
 *
 * Stage ID 是 slug，沿用 agents 表的 SLUG_RE 校验规则。
 * id 同时作显示名（当前不支持中文显示名，未来需要再加 name 字段）。
 * mentioned_agent_ids 存储为 JSON 数组字符串。
 * 列表按 id 字母升序排序（用户通过 slug 命名控制顺序）。
 * 硬删除。
 */
import { asc, eq } from 'drizzle-orm'
import { SLUG_RE, validateSlug } from './agents'
import type { DrizzleDb } from './database'
import { stages } from './schema'

export { SLUG_RE, validateSlug }

export interface StageRow {
  id: string
  auto_comment: string | null
  mentioned_agent_ids: string[]
  boss_only: boolean
  created_at: number
  updated_at: number
}

type StageDbRow = {
  id: string
  autoComment: string | null
  mentionedAgentIds: string | null
  bossOnly: number
  createdAt: number
  updatedAt: number
}

function parseJsonArray(raw: string): string[] {
  try {
    return JSON.parse(raw)
  } catch {
    return []
  }
}

function toStageRow(row: StageDbRow): StageRow {
  return {
    id: row.id,
    auto_comment: row.autoComment,
    mentioned_agent_ids: parseJsonArray(row.mentionedAgentIds ?? '[]'),
    boss_only: row.bossOnly === 1,
    created_at: row.createdAt,
    updated_at: row.updatedAt,
  }
}

export function listStages(db: DrizzleDb): StageRow[] {
  const rows = db.select().from(stages).orderBy(asc(stages.id)).all() as StageDbRow[]
  return rows.map(toStageRow)
}

export function getStage(db: DrizzleDb, id: string): StageRow | undefined {
  const row = db.select().from(stages).where(eq(stages.id, id)).get() as StageDbRow | undefined
  return row ? toStageRow(row) : undefined
}

interface CreateStageData {
  id: string
  auto_comment?: string | null
  mentioned_agent_ids?: string[]
  boss_only?: boolean
}

export function createStage(db: DrizzleDb, data: CreateStageData): StageRow {
  const now = Date.now()
  db.insert(stages)
    .values({
      id: data.id,
      autoComment: data.auto_comment ?? null,
      mentionedAgentIds: JSON.stringify(data.mentioned_agent_ids ?? []),
      bossOnly: data.boss_only ? 1 : 0,
      createdAt: now,
      updatedAt: now,
    })
    .run()
  return getStage(db, data.id)!
}

interface UpdateStageData {
  auto_comment?: string | null
  mentioned_agent_ids?: string[]
  boss_only?: boolean
}

export function updateStage(
  db: DrizzleDb,
  id: string,
  data: UpdateStageData,
): StageRow | undefined {
  const existing = getStage(db, id)
  if (!existing) return undefined

  const now = Date.now()
  const sets: Record<string, unknown> = { updatedAt: now }

  if (data.auto_comment !== undefined) sets.autoComment = data.auto_comment
  if (data.mentioned_agent_ids !== undefined) {
    sets.mentionedAgentIds = JSON.stringify(data.mentioned_agent_ids)
  }
  if (data.boss_only !== undefined) sets.bossOnly = data.boss_only ? 1 : 0

  db.update(stages).set(sets).where(eq(stages.id, id)).run()
  return getStage(db, id)
}

export function deleteStage(db: DrizzleDb, id: string): boolean {
  const existing = getStage(db, id)
  if (!existing) return false
  db.delete(stages).where(eq(stages.id, id)).run()
  return true
}
