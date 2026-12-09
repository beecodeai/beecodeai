/**
 * 记忆条目的存储原语：行加载、计数、淘汰留痕、删除原因与父条状态派生。
 */
import { and, count, eq, inArray, isNull } from 'drizzle-orm'
import type { ServerOrm } from '../db/database.js'
import { memoryEntries, taskEvents, tasks } from '../db/schema.js'
import type { MemoryDb, MemoryDeletedReason, MemoryRow } from './memory-entry-model.js'
import { isEffectiveQuoteStatus } from './memory-entry-model.js'

export async function loadTaskRow(db: MemoryDb, taskId: number) {
  const [task] = await db.select().from(tasks).where(eq(tasks.id, taskId)).limit(1)
  return task
}
export async function loadEventRow(db: MemoryDb, eventId: number) {
  const [event] = await db.select().from(taskEvents).where(eq(taskEvents.id, eventId)).limit(1)
  return event
}
export async function loadEntryRow(db: MemoryDb, id: number): Promise<MemoryRow | undefined> {
  const [entry] = await db.select().from(memoryEntries).where(eq(memoryEntries.id, id)).limit(1)
  return entry
}

/** 团队详情用：有效团队记忆条数（quote 的 unverified + verified，未删除）。 */
export async function teamMemoryCount(db: ServerOrm, teamId: number): Promise<number> {
  const [row] = await db
    .select({ value: count() })
    .from(memoryEntries)
    .where(
      and(
        eq(memoryEntries.kind, 'quote'),
        eq(memoryEntries.scope, 'team'),
        eq(memoryEntries.teamId, teamId),
        inArray(memoryEntries.status, ['unverified', 'verified']),
        isNull(memoryEntries.deletedAt),
      ),
    )
  return Number(row?.value ?? 0)
}

export async function activeReinforceCount(db: MemoryDb, parentId: number): Promise<number> {
  const [row] = await db
    .select({ value: count() })
    .from(memoryEntries)
    .where(
      and(
        eq(memoryEntries.kind, 'reinforce'),
        eq(memoryEntries.parentId, parentId),
        eq(memoryEntries.status, 'active'),
        isNull(memoryEntries.deletedAt),
      ),
    )
  return Number(row?.value ?? 0)
}

async function hasEvictionTrace(db: MemoryDb, id: number): Promise<boolean> {
  const [row] = await db
    .select({ id: memoryEntries.id })
    .from(memoryEntries)
    .where(
      and(
        eq(memoryEntries.kind, 'forgot'),
        eq(memoryEntries.parentId, id),
        eq(memoryEntries.status, 'active'),
        isNull(memoryEntries.deletedAt),
        eq(memoryEntries.content, ''),
      ),
    )
    .limit(1)
  return row !== undefined
}

/** 撤回容量淘汰留痕；quote 与 reinforce 恢复共用。只撤 content='' 的容量留痕，不碰人工遗忘。 */
export async function withdrawEvictionTrace(
  tx: MemoryDb,
  id: number,
  actorUserId: number,
  at: number,
): Promise<void> {
  await tx
    .update(memoryEntries)
    .set({ deletedAt: at, deletedByUserId: actorUserId, updatedAt: at })
    .where(
      and(
        eq(memoryEntries.kind, 'forgot'),
        eq(memoryEntries.parentId, id),
        eq(memoryEntries.status, 'active'),
        isNull(memoryEntries.deletedAt),
        eq(memoryEntries.content, ''),
      ),
    )
}

/**
 * 删除原因只给能推出的事实：
 * - 强化的父条不可用优先（父条已遗忘 / 已删），不论强化自身是否已删；
 * - 父条「已遗忘」优先于「已删除」：已遗忘的父条本身不能恢复，不能把用户指向做不到的动作；
 * - 自身已删且已生效时，有 active 空白 forgot 留痕 = 容量淘汰，否则人工删除；
 * - 草稿 / 已遗忘 / forgot 留痕不给原因。
 */
export async function deletedReasonOf(
  db: MemoryDb,
  entry: MemoryRow,
  parentRow: MemoryRow | undefined,
): Promise<MemoryDeletedReason | null> {
  const selfDeleted = entry.deletedAt !== null
  if (entry.kind === 'reinforce') {
    // 遗忘优先于删除：已遗忘的父条不能恢复，不能给「先恢复所属记忆」的误导。
    // 父条被遗忘时子条会级联置为 forgotten，所以在状态判断之前先看父条。
    if (parentRow?.status === 'forgotten') return 'parent-forgotten'
    if (entry.status !== 'active') return null
    if (!parentRow || parentRow.deletedAt !== null) return 'parent-deleted'
    if (!selfDeleted) return null
    return (await hasEvictionTrace(db, Number(entry.id))) ? 'evicted' : 'manual'
  }
  if (entry.kind === 'quote' && isEffectiveQuoteStatus(entry.status) && selfDeleted)
    return (await hasEvictionTrace(db, Number(entry.id))) ? 'evicted' : 'manual'
  return null
}

export async function recomputeParentStatus(db: MemoryDb, parentId: number): Promise<void> {
  const parent = await loadEntryRow(db, parentId)
  if (parent?.status !== 'verified') return
  const remaining = await activeReinforceCount(db, parentId)
  if (remaining > 0) return
  await db
    .update(memoryEntries)
    .set({ status: 'unverified', updatedAt: Date.now() })
    .where(eq(memoryEntries.id, parentId))
}
