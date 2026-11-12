import {
  and,
  asc,
  count,
  desc,
  eq,
  inArray,
  isNotNull,
  isNull,
  lt,
  ne,
  notInArray,
  or,
  sql,
  sum,
} from 'drizzle-orm'
import { alias } from 'drizzle-orm/pg-core'
import { parseAttachmentRef } from '../attachment-ref.js'
import { objectNotFound } from '../business-shared.js'
import type { ServerOrm } from '../db/database.js'
import { memoryEntries, taskEvents, tasks } from '../db/schema.js'
import { RpcError } from '../errors.js'
import { extractMentions } from '../markdown-mentions.js'
import { canReadTeam, type RepoReadActor, teamPermissionDenied } from '../repo-visibility.js'
import { isPrivilegedExecutor } from '../request-author-context.js'
import { memoryIdsOfAttachment } from './memory-recall.js'
import { estimateTokens } from './token-estimator.js'

const DQ = String.fromCharCode(34)
const NL = String.fromCharCode(10)

export const MEMORY_SCOPE_CAPACITY_TOKENS = 16_000
export const MEMORY_MAX_REINFORCES = 5
export const MEMORY_CONTENT_MAX_TOKENS = 40
export const MEMORY_SOURCE_TEXT_MAX_TOKENS = 40
export const MEMORY_EXPOSITION_MAX_TOKENS = 60
export const MEMORY_BACKGROUND_MAX_TOKENS = 100
export const MEMORY_SIMILARITY_MIN = 0.67

export type MemoryKind = 'quote' | 'reinforce' | 'forgot'
export type MemoryScope = 'user' | 'team'
export type MemoryStatus = 'draft' | 'unverified' | 'verified' | 'forgotten' | 'active'
export type MemoryDeletedReason = 'evicted' | 'manual' | 'parent-deleted' | 'parent-forgotten'
export interface MemoryAuthor {
  type: 'user' | 'agent' | 'system'
  id: number | null
  taskId: number | null
}
export interface MemoryActor {
  userId: number
  isSuperAdmin: boolean
}

type MemoryRow = typeof memoryEntries.$inferSelect
type Tx = Parameters<Parameters<ServerOrm['transaction']>[0]>[0]
type MemoryDb = ServerOrm | Tx

export interface MemoryEntryLite {
  id: number
  kind: MemoryKind
  status: MemoryStatus | null
  parentId: number | null
  scope: MemoryScope
  content: string
  reinforceCount: number
  createdAt: number
  sourceTaskId: number
  sourceTaskTitle: string | null
  deletedAt: number | null
  firstRecalledAt: number | null
  firstRecalledTaskId: number | null
  lastRecalledAt: number | null
  lastRecalledTaskId: number | null
}
export interface MemoryChildView {
  id: number
  kind: MemoryKind
  status: MemoryStatus | null
  content: string
  background: string
  exposition: string
  sourceTaskId: number
  sourceTaskTitle: string | null
  createdAt: number
}
export interface MemorySourceView {
  eventId: number
  taskId: number
  taskTitle: string | null
  text: string
  userId: number | null
  createdAt: number
}
export interface MemoryEntryView {
  id: number
  kind: MemoryKind
  status: MemoryStatus | null
  parentId: number | null
  scope: MemoryScope | null
  content: string
  background: string
  exposition: string
  sourceEventId: number
  sourceTaskId: number
  sourceTaskTitle: string | null
  sourceText: string
  sourceUserId: number | null
  reinforceCount: number
  createdAt: number
  updatedAt: number
  deletedAt: number | null
  /** 该行自己的 deletedAt 是否非空；用于区分父条已删的两种文案。 */
  selfDeleted: boolean
  deletedReason: MemoryDeletedReason | null
  firstRecalledAt: number | null
  firstRecalledTaskId: number | null
  lastRecalledAt: number | null
  lastRecalledTaskId: number | null
}
export interface MemoryGetResult {
  entry: MemoryEntryView
  children: MemoryChildView[]
  /** 该 quote 下已删的 active 强化，用于进入恢复；父条已删 / 已遗忘时为空。 */
  deletedChildren: MemoryChildView[]
  parent: { id: number; kind: MemoryKind; content: string } | null
  source: MemorySourceView
}
export interface EffectiveReinforce {
  id: number
  content: string
  exposition: string
}
export interface EffectiveMemory {
  id: number
  status: MemoryStatus
  content: string
  exposition: string
  reinforces: EffectiveReinforce[]
}
export interface EffectiveMemoryGroup {
  scope: MemoryScope
  memories: EffectiveMemory[]
}

// 字符相似度：去掉空白与标点后，按字符二元组求 Dice 系数；不引入 tokenizer/embedding。
function ignoredForSimilarity(ch: string): boolean {
  const code = ch.codePointAt(0) ?? 0
  if (code <= 0x20) return true
  if (code >= 0x21 && code <= 0x2f) return true
  if (code >= 0x3a && code <= 0x40) return true
  if (code >= 0x5b && code <= 0x60) return true
  if (code >= 0x7b && code <= 0x7e) return true
  if (code >= 0x2000 && code <= 0x206f) return true
  if (code >= 0x3000 && code <= 0x303f) return true
  if (code >= 0xff01 && code <= 0xff0f) return true
  if (code >= 0xff1a && code <= 0xff20) return true
  if (code >= 0xff3b && code <= 0xff40) return true
  if (code >= 0xff5b && code <= 0xff65) return true
  return false
}
function bigrams(value: string): Map<string, number> {
  const chars = Array.from(value).filter((ch) => !ignoredForSimilarity(ch))
  const map = new Map<string, number>()
  if (chars.length < 2) {
    if (chars.length === 1) map.set(chars[0] as string, 1)
    return map
  }
  for (let index = 0; index + 1 < chars.length; index += 1) {
    const key = String(chars[index]) + String(chars[index + 1])
    map.set(key, (map.get(key) ?? 0) + 1)
  }
  return map
}
export function diceSimilarity(left: string, right: string): number {
  const a = bigrams(left)
  const b = bigrams(right)
  let totalA = 0
  for (const value of a.values()) totalA += value
  let totalB = 0
  for (const value of b.values()) totalB += value
  if (totalA === 0 && totalB === 0) return 1
  if (totalA === 0 || totalB === 0) return 0
  let intersection = 0
  for (const [key, value] of a) intersection += Math.min(value, b.get(key) ?? 0)
  return (2 * intersection) / (totalA + totalB)
}

function fieldLimit(label: string, value: string, max: number): void {
  const tokens = estimateTokens(value)
  if (tokens > max)
    throw new RpcError('MEMORY_FIELD_LIMIT', `${label} 不能超过 ${max} tokens，当前 ${tokens}`)
}
function permissionDenied(message: string): never {
  throw new RpcError('PermissionDenied', message)
}
function notFound(id: number): never {
  return objectNotFound('memory', id)
}
function tokenCountOf(content: string, exposition: string): number {
  return estimateTokens(content + exposition)
}

async function loadTaskRow(db: MemoryDb, taskId: number) {
  const [task] = await db.select().from(tasks).where(eq(tasks.id, taskId)).limit(1)
  return task
}
async function loadEventRow(db: MemoryDb, eventId: number) {
  const [event] = await db.select().from(taskEvents).where(eq(taskEvents.id, eventId)).limit(1)
  return event
}
async function loadEntryRow(db: MemoryDb, id: number): Promise<MemoryRow | undefined> {
  const [entry] = await db.select().from(memoryEntries).where(eq(memoryEntries.id, id)).limit(1)
  return entry
}
function isEffectiveQuoteStatus(status: string | null): boolean {
  return status === 'unverified' || status === 'verified'
}
function isEffectiveTarget(kind: MemoryKind, status: string | null): boolean {
  if (kind === 'quote') return isEffectiveQuoteStatus(status)
  if (kind === 'reinforce') return status === 'active'
  return false
}

async function scopeUsedTokens(db: MemoryDb, scope: MemoryScope, scopeId: number): Promise<number> {
  const scopeCondition =
    scope === 'team' ? eq(memoryEntries.teamId, scopeId) : eq(memoryEntries.userId, scopeId)
  const quoteWhere = and(
    eq(memoryEntries.kind, 'quote'),
    eq(memoryEntries.scope, scope),
    scopeCondition,
    inArray(memoryEntries.status, ['unverified', 'verified']),
    isNull(memoryEntries.deletedAt),
  )
  const [quoteSum] = await db
    .select({ total: sum(memoryEntries.tokenCount) })
    .from(memoryEntries)
    .where(quoteWhere)
  const quoteIds = db.select({ id: memoryEntries.id }).from(memoryEntries).where(quoteWhere)
  const [reinforceSum] = await db
    .select({ total: sum(memoryEntries.tokenCount) })
    .from(memoryEntries)
    .where(
      and(
        eq(memoryEntries.kind, 'reinforce'),
        eq(memoryEntries.status, 'active'),
        isNull(memoryEntries.deletedAt),
        inArray(memoryEntries.parentId, quoteIds),
      ),
    )
  return Number(quoteSum?.total ?? 0) + Number(reinforceSum?.total ?? 0)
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
async function activeReinforceCount(db: MemoryDb, parentId: number): Promise<number> {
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
async function withdrawEvictionTrace(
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
async function deletedReasonOf(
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

async function recomputeParentStatus(db: MemoryDb, parentId: number): Promise<void> {
  const parent = await loadEntryRow(db, parentId)
  if (parent?.status !== 'verified') return
  const remaining = await activeReinforceCount(db, parentId)
  if (remaining > 0) return
  await db
    .update(memoryEntries)
    .set({ status: 'unverified', updatedAt: Date.now() })
    .where(eq(memoryEntries.id, parentId))
}

export interface EvictedMemory {
  id: number
  content: string
}

/**
 * 容量淘汰：按每条记忆自己的价值分排序，淘汰最低的一条。
 *
 * 价值分：α = 1 + 2×min(自己恢复次数, 5) + min(被 confirm 提案引用次数, 5)，p = α/(α+1)。
 * 候选只有两类：
 * - quote：生效、没有 active 子条；
 * - reinforce：active、父条仍生效。
 * 子条只能在父条下注入，父条没了子条就失去作用，所以父条有 active 子条时不进候选，子条先走。
 * 排序用 updatedAt / id 打破同分；只锁被选中的那一行。
 * 没有候选（仍装不下）时返回 ok=false，由上层抛 MEMORY_SCOPE_FULL 交给 Agent 兜底 forget。
 */
async function makeRoomInScope(
  tx: Tx,
  input: {
    scope: MemoryScope
    scopeId: number
    needed: number
    /** reinforce 场景传父记忆 id，避免淘汰掉刚被强化的父条、或它的其他子条；quote 传 null。 */
    excludeId: number | null
    evictorUserId: number
    /** 触发本次 accept 的来源（审计用），取被 accept 草稿自己的来源事件。 */
    source: { eventId: number; taskId: number; text: string; userId: number }
  },
): Promise<{ evicted: EvictedMemory[]; ok: boolean }> {
  const evicted: EvictedMemory[] = []
  let used = await scopeUsedTokens(tx, input.scope, input.scopeId)
  while (used + input.needed > MEMORY_SCOPE_CAPACITY_TOKENS) {
    const scopeCondition =
      input.scope === 'team'
        ? eq(memoryEntries.teamId, input.scopeId)
        : eq(memoryEntries.userId, input.scopeId)
    // 自己恢复次数：被容量淘汰后又被恢复（content='' 的留痕被撤回）的次数。
    const trace = alias(memoryEntries, 'trace')
    const restoreCount = tx
      .select({ value: count() })
      .from(trace)
      .where(
        and(
          eq(trace.kind, 'forgot'),
          eq(trace.parentId, memoryEntries.id),
          eq(trace.content, ''),
          isNotNull(trace.deletedAt),
        ),
      )
    const alpha = sql`1 + 2 * LEAST((${restoreCount}), 5) + LEAST(${memoryEntries.confirmedProposalCitationCount}, 5)`
    const child = alias(memoryEntries, 'child')
    const hasActiveChild = tx
      .select({ value: sql`1` })
      .from(child)
      .where(
        and(
          eq(child.parentId, memoryEntries.id),
          eq(child.kind, 'reinforce'),
          eq(child.status, 'active'),
          isNull(child.deletedAt),
        ),
      )
    const parent = alias(memoryEntries, 'parent')
    const liveParent = tx
      .select({ value: sql`1` })
      .from(parent)
      .where(
        and(
          eq(parent.id, memoryEntries.parentId),
          isNull(parent.deletedAt),
          inArray(parent.status, ['unverified', 'verified']),
        ),
      )
    const forgotTargets = tx
      .select({ parentId: memoryEntries.parentId })
      .from(memoryEntries)
      .where(and(eq(memoryEntries.kind, 'forgot'), isNull(memoryEntries.deletedAt)))
    const conditions = [
      eq(memoryEntries.scope, input.scope),
      scopeCondition,
      isNull(memoryEntries.deletedAt),
      notInArray(memoryEntries.id, forgotTargets),
      sql`(
        (${memoryEntries.kind} = 'quote' AND ${memoryEntries.status} IN ('unverified','verified')
          AND NOT EXISTS (${hasActiveChild}))
        OR
        (${memoryEntries.kind} = 'reinforce' AND ${memoryEntries.status} = 'active'
          AND EXISTS (${liveParent}))
      )`,
    ]
    if (input.excludeId !== null) {
      const excludeId = input.excludeId
      conditions.push(sql`${memoryEntries.id} <> ${excludeId}`)
      conditions.push(
        sql`(${memoryEntries.parentId} IS NULL OR ${memoryEntries.parentId} <> ${excludeId})`,
      )
    }
    const [victim] = await tx
      .select({
        id: memoryEntries.id,
        kind: memoryEntries.kind,
        parentId: memoryEntries.parentId,
        content: memoryEntries.content,
      })
      .from(memoryEntries)
      .where(and(...conditions))
      .orderBy(
        asc(sql`(${alpha})::numeric / ((${alpha}) + 1)`),
        asc(memoryEntries.updatedAt),
        asc(memoryEntries.id),
      )
      .limit(1)
      .for('update')
    if (!victim) return { evicted, ok: false }
    const at = Date.now()
    await tx
      .update(memoryEntries)
      .set({ deletedAt: at, deletedByUserId: input.evictorUserId, updatedAt: at })
      .where(eq(memoryEntries.id, victim.id))
    // 留痕复用现有 forgot 行：content/background 留空串，tokenCount=0；恢复时撤回留痕。
    await tx.insert(memoryEntries).values({
      kind: 'forgot',
      parentId: victim.id,
      status: 'active',
      scope: input.scope,
      teamId: input.scope === 'team' ? input.scopeId : null,
      userId: input.scope === 'user' ? input.scopeId : null,
      content: '',
      background: '',
      exposition:
        victim.kind === 'quote'
          ? '容量淘汰：本 scope 记忆已满，accept 新记忆时程序按价值淘汰了最久未活动的一条。'
          : '容量淘汰：本 scope 记忆已满，accept 新记忆时程序按价值淘汰了这条强化。',
      tokenCount: 0,
      sourceEventId: input.source.eventId,
      sourceTaskId: input.source.taskId,
      sourceText: input.source.text,
      sourceUserId: input.source.userId,
      createdAt: at,
      updatedAt: at,
    })
    if (victim.kind === 'reinforce' && victim.parentId !== null)
      await recomputeParentStatus(tx, Number(victim.parentId))
    evicted.push({ id: Number(victim.id), content: victim.content })
    used = await scopeUsedTokens(tx, input.scope, input.scopeId)
  }
  return { evicted, ok: true }
}

/**
 * 负责人 confirm「讨论 → 实施」的提案时，给提案正文和 .md 附件里引用的每条记忆 +1。
 * - 用 confirm 事件 id 定位 proposal.id < confirm.id 的最近一条，不取执行时最新；
 * - 正文和 .md 附件都读，只看 mention，不做标题 / 小节 / 关键词判断；
 * - 按行计，不按父子归并；同一提案重复 confirm 不重复计；
 * - 逐条按 id 降序更新，和淘汰的「子条 → 父条」锁序一致。
 */
export async function recordConfirmedProposalCitations(
  db: ServerOrm,
  input: { taskId: number; confirmEventId: number; attachmentDir: string },
): Promise<number> {
  const [proposal] = await db
    .select({ id: taskEvents.id, content: taskEvents.content })
    .from(taskEvents)
    .where(
      and(
        eq(taskEvents.taskId, input.taskId),
        eq(taskEvents.workflowAction, 'proposal'),
        lt(taskEvents.id, input.confirmEventId),
      ),
    )
    .orderBy(desc(taskEvents.id))
    .limit(1)
  if (!proposal) return 0
  const mentions = extractMentions(proposal.content ?? '')
  const ids = new Set(mentions.memoryIds)
  for (const ref of mentions.attachmentRefs) {
    if (!ref.toLowerCase().endsWith('.md')) continue
    for (const id of await memoryIdsOfAttachment(
      db,
      parseAttachmentRef(ref).id,
      input.attachmentDir,
    ))
      ids.add(id)
  }
  if (ids.size === 0) return 0
  let counted = 0
  for (const id of [...ids].sort((a, b) => b - a)) {
    const updated = await db
      .update(memoryEntries)
      .set({
        confirmedProposalCitationCount: sql`${memoryEntries.confirmedProposalCitationCount} + 1`,
        lastConfirmedProposalEventId: Number(proposal.id),
      })
      .where(
        and(
          eq(memoryEntries.id, id),
          inArray(memoryEntries.kind, ['quote', 'reinforce']),
          or(
            isNull(memoryEntries.lastConfirmedProposalEventId),
            ne(memoryEntries.lastConfirmedProposalEventId, Number(proposal.id)),
          ),
        ),
      )
      .returning({ id: memoryEntries.id })
    counted += updated.length
  }
  return counted
}

function assertAuthorCanWrite(author: MemoryAuthor): { agentId: number; taskId: number } {
  if (author.type !== 'agent' || author.id === null || author.taskId === null)
    throw new RpcError('AuthenticationRequired', '仅智能体可以写入记忆')
  return { agentId: author.id, taskId: author.taskId }
}

export interface RecordMemoryInput {
  author: MemoryAuthor
  actor: MemoryActor
  eventId: number
  content: string
  sourceText: string
  background: string
  exposition: string
  scope?: MemoryScope
  reinforceId?: number
  forgetId?: number
}
export interface RecordedMemory {
  id: number
  kind: MemoryKind
  status: 'draft'
}
export async function recordMemoryEntry(
  db: ServerOrm,
  input: RecordMemoryInput,
): Promise<RecordedMemory> {
  const { agentId, taskId } = assertAuthorCanWrite(input.author)
  fieldLimit('content', input.content, MEMORY_CONTENT_MAX_TOKENS)
  fieldLimit('sourceText', input.sourceText, MEMORY_SOURCE_TEXT_MAX_TOKENS)
  fieldLimit('exposition', input.exposition, MEMORY_EXPOSITION_MAX_TOKENS)
  fieldLimit('background', input.background, MEMORY_BACKGROUND_MAX_TOKENS)
  if (input.content.trim().length === 0 || input.sourceText.trim().length === 0)
    throw new RpcError('MEMORY_FIELD_LIMIT', 'content 与 sourceText 不能为空')
  if (input.reinforceId !== undefined && input.forgetId !== undefined)
    throw new RpcError('InvalidParams', '--reinforce 与 --forget 只能二选一')
  const event = await loadEventRow(db, input.eventId)
  if (!event || event.taskId !== taskId)
    throw new RpcError('MEMORY_EVENT_NOT_USER', '来源事件必须属于当前任务')
  if (event.authorType !== 'user' || event.authorId === null || event.content === null)
    throw new RpcError('MEMORY_EVENT_NOT_USER', '来源事件必须是用户评论')
  const sourceUserId = event.authorId
  if (!event.content.includes(input.sourceText))
    throw new RpcError('MEMORY_SOURCE_NOT_VERBATIM', 'sourceText 必须是该评论的逐字子串')
  if (diceSimilarity(input.content, input.sourceText) < MEMORY_SIMILARITY_MIN)
    throw new RpcError('MEMORY_SIMILARITY_LOW', 'content 与原话的相似度过低')
  const now = Date.now()
  return db.transaction(async (tx) => {
    const task = await loadTaskRow(tx, taskId)
    if (task?.status !== 'open') throw new RpcError('MEMORY_TARGET_INVALID', '当前任务不可写入记忆')
    if (!task.agentIds.includes(agentId))
      throw new RpcError('MEMORY_NOT_YOUR_TASK', '你不是该任务的成员')
    // 新建 / 强化 / 遗忘三类写入都只由任务 executor 落地（Reviewer 只审；单 Agent 自审）。
    if (task.executorAgentId !== agentId)
      throw new RpcError('PermissionDenied', '只有任务执行者可以写入记忆')
    if (input.reinforceId !== undefined) {
      const targetId = input.reinforceId
      const target = await loadEntryRow(tx, targetId)
      if (
        !target ||
        target.deletedAt !== null ||
        target.kind !== 'quote' ||
        !isEffectiveQuoteStatus(target.status)
      )
        throw new RpcError('MEMORY_TARGET_INVALID', '强化的目标必须是已生效的记忆')
      if (Number(target.sourceTaskId) === taskId)
        throw new RpcError(
          'MEMORY_SELF_REINFORCE',
          '同一任务不能强化自己创建的记忆，必须来自其他任务',
        )
      const [sameEvent] = await tx
        .select({ id: memoryEntries.id })
        .from(memoryEntries)
        .where(
          and(
            eq(memoryEntries.sourceEventId, input.eventId),
            eq(memoryEntries.parentId, targetId),
            eq(memoryEntries.kind, 'reinforce'),
            isNull(memoryEntries.deletedAt),
          ),
        )
        .limit(1)
      if (sameEvent) throw new RpcError('MEMORY_EVENT_DUPLICATE', '该事件已用于强化这条记忆')
      const [sameTask] = await tx
        .select({ id: memoryEntries.id })
        .from(memoryEntries)
        .where(
          and(
            eq(memoryEntries.parentId, targetId),
            eq(memoryEntries.sourceTaskId, taskId),
            eq(memoryEntries.kind, 'reinforce'),
            isNull(memoryEntries.deletedAt),
          ),
        )
        .limit(1)
      if (sameTask)
        throw new RpcError('MEMORY_REINFORCE_DUPLICATE', '同一任务对同一条记忆只能强化一次')
      if (target.scope === 'team' && Number(target.teamId) !== Number(task.teamId))
        throw new RpcError('PermissionDenied', '不能强化其他团队的记忆')
      const [row] = await tx
        .insert(memoryEntries)
        .values({
          kind: 'reinforce',
          parentId: targetId,
          status: 'draft',
          scope: target.scope,
          teamId: target.teamId,
          userId: target.userId,
          content: input.content,
          background: input.background,
          exposition: input.exposition,
          tokenCount: tokenCountOf(input.content, input.exposition),
          sourceEventId: input.eventId,
          sourceTaskId: taskId,
          sourceText: input.sourceText,
          sourceUserId,
          createdAt: now,
          updatedAt: now,
        })
        .returning({ id: memoryEntries.id })
      return { id: Number(row?.id), kind: 'reinforce', status: 'draft' }
    }
    if (input.forgetId !== undefined) {
      const targetId = input.forgetId
      const target = await loadEntryRow(tx, targetId)
      if (
        !target ||
        target.deletedAt !== null ||
        !isEffectiveTarget(target.kind as MemoryKind, target.status)
      )
        throw new RpcError('MEMORY_TARGET_INVALID', '遗忘的目标必须是已生效的记忆或强化')
      const [sameEvent] = await tx
        .select({ id: memoryEntries.id })
        .from(memoryEntries)
        .where(
          and(
            eq(memoryEntries.sourceEventId, input.eventId),
            eq(memoryEntries.parentId, targetId),
            eq(memoryEntries.kind, 'forgot'),
            isNull(memoryEntries.deletedAt),
          ),
        )
        .limit(1)
      if (sameEvent) throw new RpcError('MEMORY_EVENT_DUPLICATE', '该事件已用于遗忘这条记录')
      const [sameTarget] = await tx
        .select({ id: memoryEntries.id })
        .from(memoryEntries)
        .where(
          and(
            eq(memoryEntries.parentId, targetId),
            eq(memoryEntries.kind, 'forgot'),
            isNull(memoryEntries.deletedAt),
          ),
        )
        .limit(1)
      if (sameTarget) throw new RpcError('MEMORY_FORGET_DUPLICATE', '该目标已有遗忘记录')
      if (target.scope === 'team' && Number(target.teamId) !== Number(task.teamId))
        throw new RpcError('PermissionDenied', '不能遗忘其他团队的记忆')
      const [row] = await tx
        .insert(memoryEntries)
        .values({
          kind: 'forgot',
          parentId: targetId,
          status: 'draft',
          scope: target.scope,
          teamId: target.teamId,
          userId: target.userId,
          content: input.content,
          background: input.background,
          exposition: input.exposition,
          tokenCount: 0,
          sourceEventId: input.eventId,
          sourceTaskId: taskId,
          sourceText: input.sourceText,
          sourceUserId,
          createdAt: now,
          updatedAt: now,
        })
        .returning({ id: memoryEntries.id })
      return { id: Number(row?.id), kind: 'forgot', status: 'draft' }
    }
    const scope = input.scope
    if (scope !== 'user' && scope !== 'team')
      throw new RpcError('InvalidParams', '新建记忆必须提供 --scope user|team')
    const teamId = scope === 'team' ? Number(task.teamId) : null
    const ownerUserId = task.ownerUserId === null ? null : Number(task.ownerUserId)
    const userId = scope === 'user' ? ownerUserId : null
    if (scope === 'user' && userId === null)
      throw new RpcError('MEMORY_TARGET_INVALID', '当前任务没有负责人，无法写入用户级记忆')
    // 一条记忆 = 一条评论里的一句原话：同一句原话只对应一条记忆。
    // 完全相同的提交幂等返回已有草稿；有任何差异都明确报错，不静默覆盖。
    const [sameQuote] = await tx
      .select({
        id: memoryEntries.id,
        status: memoryEntries.status,
        content: memoryEntries.content,
        background: memoryEntries.background,
        exposition: memoryEntries.exposition,
        scope: memoryEntries.scope,
      })
      .from(memoryEntries)
      .where(
        and(
          eq(memoryEntries.kind, 'quote'),
          eq(memoryEntries.sourceEventId, input.eventId),
          eq(memoryEntries.sourceText, input.sourceText),
          isNull(memoryEntries.deletedAt),
          ne(memoryEntries.status, 'forgotten'),
        ),
      )
      .limit(1)
    if (sameQuote) {
      const unchanged =
        sameQuote.status === 'draft' &&
        sameQuote.content === input.content &&
        sameQuote.background === input.background &&
        sameQuote.exposition === input.exposition &&
        sameQuote.scope === scope
      if (unchanged) return { id: Number(sameQuote.id), kind: 'quote', status: 'draft' }
      throw new RpcError('MEMORY_EVENT_DUPLICATE', `该评论的这句原话已记录为记忆 ${sameQuote.id}`)
    }
    const [row] = await tx
      .insert(memoryEntries)
      .values({
        kind: 'quote',
        parentId: null,
        status: 'draft',
        scope,
        teamId,
        userId,
        content: input.content,
        background: input.background,
        exposition: input.exposition,
        tokenCount: tokenCountOf(input.content, input.exposition),
        sourceEventId: input.eventId,
        sourceTaskId: taskId,
        sourceText: input.sourceText,
        sourceUserId,
        createdAt: now,
        updatedAt: now,
      })
      .returning({ id: memoryEntries.id })
    return { id: Number(row?.id), kind: 'quote', status: 'draft' }
  })
}

export interface ReviewMemoryInput {
  author: MemoryAuthor
  actor: MemoryActor
  id: number
  action: 'accept' | 'reject'
}
export interface ReviewedMemory {
  id: number
  kind: MemoryKind
  status: MemoryStatus | null
  deleted: boolean
  /** 本次 accept 为了腾容量自动淘汰掉的条目（供结果评论披露）。 */
  evicted: EvictedMemory[]
}
export async function reviewMemoryEntry(
  db: ServerOrm,
  input: ReviewMemoryInput,
): Promise<ReviewedMemory> {
  const { agentId, taskId } = assertAuthorCanWrite(input.author)
  const now = Date.now()
  return db.transaction(async (tx) => {
    const entry = await loadEntryRow(tx, input.id)
    if (!entry) notFound(input.id)
    if (entry.deletedAt !== null) {
      // 已删除条目对其他任务仍按“不存在”处理，保持改前语义，不新增暴露。
      if (Number(entry.sourceTaskId) !== taskId) notFound(input.id)
      throw new RpcError('MEMORY_TARGET_GONE', `记忆 ${input.id} 已删除，无法审批`)
    }
    if (entry.status !== 'draft') throw new RpcError('MEMORY_NOT_DRAFT', '只有草稿可以审批')
    if (Number(entry.sourceTaskId) !== taskId)
      throw new RpcError('MEMORY_NOT_YOUR_TASK', '只能审批本任务产生的草稿')
    const task = await loadTaskRow(tx, taskId)
    if (
      task?.status !== 'open' ||
      task.reviewerAgentId !== agentId ||
      !task.agentIds.includes(agentId)
    )
      throw new RpcError('MEMORY_NOT_YOUR_TASK', '只有该任务的审查者可以审批')
    const kind = entry.kind as MemoryKind
    if (input.action === 'reject') {
      await tx
        .update(memoryEntries)
        .set({ deletedAt: now, deletedByUserId: input.actor.userId, updatedAt: now })
        .where(eq(memoryEntries.id, input.id))
      return { id: input.id, kind, status: null, deleted: true, evicted: [] }
    }
    if (kind === 'quote') {
      const room = await makeRoomInScope(tx, {
        scope: entry.scope as MemoryScope,
        scopeId: Number(entry.teamId ?? entry.userId),
        needed: Number(entry.tokenCount),
        excludeId: null,
        evictorUserId: input.actor.userId,
        source: {
          eventId: Number(entry.sourceEventId),
          taskId: Number(entry.sourceTaskId),
          text: entry.sourceText,
          userId: Number(entry.sourceUserId),
        },
      })
      if (!room.ok) throw new RpcError('MEMORY_SCOPE_FULL', '记忆容量已满，且没有可淘汰的记忆')
      await tx
        .update(memoryEntries)
        .set({ status: 'unverified', updatedAt: now })
        .where(eq(memoryEntries.id, input.id))
      return { id: input.id, kind, status: 'unverified', deleted: false, evicted: room.evicted }
    }
    if (kind === 'reinforce') {
      if (entry.parentId === null) throw new RpcError('MEMORY_TARGET_GONE', '强化的父记忆不存在')
      const parent = await loadEntryRow(tx, entry.parentId)
      if (!parent || parent.deletedAt !== null || !isEffectiveQuoteStatus(parent.status))
        throw new RpcError('MEMORY_TARGET_GONE', '强化的父记忆已失效')
      if ((await activeReinforceCount(tx, parent.id)) >= MEMORY_MAX_REINFORCES)
        throw new RpcError('MEMORY_REINFORCE_LIMIT', '每条记忆最多 5 条强化')
      const room = await makeRoomInScope(tx, {
        scope: parent.scope as MemoryScope,
        scopeId: Number(parent.teamId ?? parent.userId),
        needed: Number(entry.tokenCount),
        excludeId: Number(parent.id),
        evictorUserId: input.actor.userId,
        source: {
          eventId: Number(entry.sourceEventId),
          taskId: Number(entry.sourceTaskId),
          text: entry.sourceText,
          userId: Number(entry.sourceUserId),
        },
      })
      if (!room.ok) throw new RpcError('MEMORY_SCOPE_FULL', '记忆容量已满，且没有可淘汰的记忆')
      await tx
        .update(memoryEntries)
        .set({ status: 'active', updatedAt: now })
        .where(eq(memoryEntries.id, input.id))
      if (parent.status === 'unverified')
        await tx
          .update(memoryEntries)
          .set({ status: 'verified', updatedAt: now })
          .where(eq(memoryEntries.id, parent.id))
      return { id: input.id, kind, status: 'active', deleted: false, evicted: room.evicted }
    }
    if (entry.parentId === null) throw new RpcError('MEMORY_TARGET_GONE', '遗忘的目标不存在')
    const target = await loadEntryRow(tx, entry.parentId)
    if (
      !target ||
      target.deletedAt !== null ||
      !isEffectiveTarget(target.kind as MemoryKind, target.status)
    )
      throw new RpcError('MEMORY_TARGET_GONE', '遗忘的目标已失效')
    await tx
      .update(memoryEntries)
      .set({ status: 'active', updatedAt: now })
      .where(eq(memoryEntries.id, input.id))
    // 遗忘父条时一并遗忘它仍在生效的子条：子条已无法注入、也无法恢复，留着是死行。
    // 先子条后父条，和容量淘汰的锁序一致。
    if (target.kind === 'quote')
      await tx
        .update(memoryEntries)
        .set({ status: 'forgotten', updatedAt: now })
        .where(
          and(
            eq(memoryEntries.kind, 'reinforce'),
            eq(memoryEntries.parentId, target.id),
            eq(memoryEntries.status, 'active'),
            isNull(memoryEntries.deletedAt),
          ),
        )
    await tx
      .update(memoryEntries)
      .set({ status: 'forgotten', updatedAt: now })
      .where(eq(memoryEntries.id, target.id))
    if (target.kind === 'reinforce' && target.parentId !== null)
      await recomputeParentStatus(tx, target.parentId)
    return { id: input.id, kind, status: 'active', deleted: false, evicted: [] }
  })
}

export interface ListMemoryInput {
  author: MemoryAuthor
  actor: RepoReadActor
  userId?: number
  teamId?: number
  kind?: MemoryKind | 'all'
  status?: MemoryStatus[] | 'all'
  parentId?: number
  includeDeleted?: boolean
}
type ScopeTarget = { scope: MemoryScope; scopeId: number }
async function resolveScopeTargets(
  db: MemoryDb,
  input: ListMemoryInput,
  actor: RepoReadActor,
): Promise<ScopeTarget[]> {
  if (input.userId !== undefined && input.teamId !== undefined)
    throw new RpcError('InvalidParams', '--user 与 --team 互斥')
  if (input.teamId !== undefined) {
    if (!(await canReadTeam(db, actor, input.teamId))) teamPermissionDenied()
    return [{ scope: 'team', scopeId: input.teamId }]
  }
  if (input.userId !== undefined) return [{ scope: 'user', scopeId: input.userId }]
  const taskId = input.author.taskId
  if (taskId === null) throw new RpcError('InvalidParams', '请指定 --user 或 --team')
  const task = await loadTaskRow(db, taskId)
  if (!task) throw new RpcError('InvalidParams', '当前任务不存在')
  const candidates: ScopeTarget[] = []
  if (task.ownerUserId !== null)
    candidates.push({ scope: 'user', scopeId: Number(task.ownerUserId) })
  candidates.push({ scope: 'team', scopeId: Number(task.teamId) })
  // 个人池公开；当前任务 team 池不可见则剔除（不因团队失权挡住个人池）
  const targets: ScopeTarget[] = []
  for (const target of candidates) {
    if (target.scope === 'user' || (await canReadTeam(db, actor, target.scopeId)))
      targets.push(target)
  }
  return targets
}
function quoteScopeTargetCondition(targets: readonly ScopeTarget[]) {
  const parts = targets.map((target) =>
    and(
      eq(memoryEntries.scope, target.scope),
      target.scope === 'team'
        ? eq(memoryEntries.teamId, target.scopeId)
        : eq(memoryEntries.userId, target.scopeId),
    ),
  )
  if (parts.length === 0) return eq(memoryEntries.id, -1)
  if (parts.length === 1) return parts[0] as NonNullable<(typeof parts)[0]>
  return or(...parts) as NonNullable<(typeof parts)[0]>
}
function quoteIdsSubquery(db: MemoryDb, targets: readonly ScopeTarget[], includeDeleted: boolean) {
  const conditions = [eq(memoryEntries.kind, 'quote'), quoteScopeTargetCondition(targets)]
  if (!includeDeleted) conditions.push(isNull(memoryEntries.deletedAt))
  return db
    .select({ id: memoryEntries.id })
    .from(memoryEntries)
    .where(and(...conditions))
}
function statusesFor(input: ListMemoryInput): MemoryStatus[] | 'all' {
  if (input.status === 'all') return 'all'
  if (input.status !== undefined) return input.status
  const kind = input.kind ?? 'quote'
  if (kind === 'quote') return ['unverified', 'verified']
  if (kind === 'all') return ['unverified', 'verified', 'active']
  return ['active']
}
function liteFromRow(
  entry: MemoryRow,
  title: string | null,
  reinforceCount: number,
): MemoryEntryLite {
  return {
    id: Number(entry.id),
    kind: entry.kind as MemoryKind,
    status: entry.status as MemoryStatus | null,
    parentId: entry.parentId === null ? null : Number(entry.parentId),
    scope: entry.scope as MemoryScope,
    content: entry.content,
    reinforceCount,
    createdAt: Number(entry.createdAt),
    sourceTaskId: Number(entry.sourceTaskId),
    sourceTaskTitle: title,
    deletedAt: entry.deletedAt === null ? null : Number(entry.deletedAt),
    firstRecalledAt: entry.firstRecalledAt === null ? null : Number(entry.firstRecalledAt),
    firstRecalledTaskId:
      entry.firstRecalledTaskId === null ? null : Number(entry.firstRecalledTaskId),
    lastRecalledAt: entry.lastRecalledAt === null ? null : Number(entry.lastRecalledAt),
    lastRecalledTaskId: entry.lastRecalledTaskId === null ? null : Number(entry.lastRecalledTaskId),
  }
}
async function attachLite(
  db: MemoryDb,
  rows: Array<{ entry: MemoryRow; title: string | null }>,
): Promise<MemoryEntryLite[]> {
  const quoteIds = rows
    .filter((row) => row.entry.kind === 'quote')
    .map((row) => Number(row.entry.id))
  const counts = new Map<number, number>()
  if (quoteIds.length > 0) {
    const grouped = await db
      .select({ parentId: memoryEntries.parentId, value: count() })
      .from(memoryEntries)
      .where(
        and(
          eq(memoryEntries.kind, 'reinforce'),
          eq(memoryEntries.status, 'active'),
          isNull(memoryEntries.deletedAt),
          inArray(memoryEntries.parentId, quoteIds),
        ),
      )
      .groupBy(memoryEntries.parentId)
    for (const row of grouped) counts.set(Number(row.parentId), Number(row.value))
  }
  return rows.map((row) => liteFromRow(row.entry, row.title, counts.get(Number(row.entry.id)) ?? 0))
}
export async function listMemoryEntries(
  db: ServerOrm,
  input: ListMemoryInput,
): Promise<MemoryEntryLite[]> {
  const includeDeleted = input.includeDeleted === true
  const statusFilter = statusesFor(input)
  if (input.parentId !== undefined) {
    const parent = await loadEntryRow(db, input.parentId)
    if (!parent || (!includeDeleted && parent.deletedAt !== null)) return []
    if (parent.scope === 'team' && !(await canReadTeam(db, input.actor, Number(parent.teamId))))
      teamPermissionDenied()
    const kinds: MemoryKind[] =
      input.kind === 'reinforce' || input.kind === 'forgot' ? [input.kind] : ['reinforce', 'forgot']
    const conditions = [
      inArray(memoryEntries.kind, kinds),
      eq(memoryEntries.parentId, input.parentId),
    ]
    if (!includeDeleted) conditions.push(isNull(memoryEntries.deletedAt))
    // 子条默认给非撤回集合（draft/active），与 memory/get 的 children 一致；
    // 未显式给 status 时不能沿用 quote 的 unverified/verified。
    const childStatusFilter = input.status === 'all' ? 'all' : (input.status ?? ['draft', 'active'])
    if (childStatusFilter !== 'all')
      conditions.push(inArray(memoryEntries.status, childStatusFilter))
    const rows = await db
      .select({ entry: memoryEntries, title: tasks.title })
      .from(memoryEntries)
      .leftJoin(tasks, eq(tasks.id, memoryEntries.sourceTaskId))
      .where(and(...conditions))
      .orderBy(desc(memoryEntries.createdAt), desc(memoryEntries.id))
    return attachLite(db, rows)
  }
  const targets = await resolveScopeTargets(db, input, input.actor)
  const kinds: MemoryKind[] =
    input.kind === undefined
      ? ['quote']
      : input.kind === 'all'
        ? ['quote', 'reinforce', 'forgot']
        : [input.kind]
  const conditions = [inArray(memoryEntries.kind, kinds)]
  if (!includeDeleted) conditions.push(isNull(memoryEntries.deletedAt))
  if (statusFilter !== 'all') conditions.push(inArray(memoryEntries.status, statusFilter))
  const targetCondition = quoteScopeTargetCondition(targets)
  if (kinds.length === 1 && kinds[0] === 'quote') {
    conditions.push(targetCondition)
  } else {
    conditions.push(
      or(
        and(eq(memoryEntries.kind, 'quote'), targetCondition),
        inArray(memoryEntries.parentId, quoteIdsSubquery(db, targets, includeDeleted)),
      ) as NonNullable<(typeof conditions)[0]>,
    )
  }
  const rows = await db
    .select({ entry: memoryEntries, title: tasks.title })
    .from(memoryEntries)
    .leftJoin(tasks, eq(tasks.id, memoryEntries.sourceTaskId))
    .where(and(...conditions))
    .orderBy(desc(memoryEntries.createdAt), desc(memoryEntries.id))
  return attachLite(db, rows)
}

function childFromRow(entry: MemoryRow, title: string | null): MemoryChildView {
  return {
    id: Number(entry.id),
    kind: entry.kind as MemoryKind,
    status: entry.status as MemoryStatus | null,
    content: entry.content,
    background: entry.background,
    exposition: entry.exposition,
    sourceTaskId: Number(entry.sourceTaskId),
    sourceTaskTitle: title,
    createdAt: Number(entry.createdAt),
  }
}
export async function getMemoryEntry(
  db: ServerOrm,
  input: { id: number; actor: RepoReadActor },
): Promise<MemoryGetResult> {
  const entry = await loadEntryRow(db, input.id)
  if (!entry) notFound(input.id)
  // 归属就在本行（quote 与子条同值）；个人记忆公开
  if (entry.scope === 'team' && !(await canReadTeam(db, input.actor, Number(entry.teamId))))
    teamPermissionDenied()
  const [taskRow] = await db
    .select({ title: tasks.title })
    .from(tasks)
    .where(eq(tasks.id, entry.sourceTaskId))
    .limit(1)
  const [eventRow] = await db
    .select({ createdAt: taskEvents.createdAt, authorId: taskEvents.authorId })
    .from(taskEvents)
    .where(eq(taskEvents.id, entry.sourceEventId))
    .limit(1)
  let parent: { id: number; kind: MemoryKind; content: string } | null = null
  let parentRow: MemoryRow | undefined
  let effectiveDeleted = entry.deletedAt !== null
  let deletedAt = entry.deletedAt
  if (entry.parentId !== null) {
    parentRow = await loadEntryRow(db, entry.parentId)
    if (!parentRow) {
      effectiveDeleted = true
    } else {
      parent = {
        id: Number(parentRow.id),
        kind: parentRow.kind as MemoryKind,
        content: parentRow.content,
      }
      if (parentRow.deletedAt !== null) {
        effectiveDeleted = true
        if (deletedAt === null) deletedAt = parentRow.deletedAt
      }
    }
  }
  let children: MemoryChildView[] = []
  if (!effectiveDeleted) {
    const rows = await db
      .select({ entry: memoryEntries, title: tasks.title })
      .from(memoryEntries)
      .leftJoin(tasks, eq(tasks.id, memoryEntries.sourceTaskId))
      .where(
        and(
          eq(memoryEntries.parentId, entry.id),
          inArray(memoryEntries.kind, ['reinforce', 'forgot']),
          inArray(memoryEntries.status, ['draft', 'active']),
          isNull(memoryEntries.deletedAt),
        ),
      )
      .orderBy(asc(memoryEntries.id))
    children = rows.map((row) => childFromRow(row.entry, row.title))
  }
  const deletedReason = await deletedReasonOf(db, entry, parentRow)
  const selfDeleted = entry.deletedAt !== null
  let deletedChildren: MemoryChildView[] = []
  if (entry.kind === 'quote' && !selfDeleted && isEffectiveQuoteStatus(entry.status)) {
    const rows = await db
      .select({ entry: memoryEntries, title: tasks.title })
      .from(memoryEntries)
      .leftJoin(tasks, eq(tasks.id, memoryEntries.sourceTaskId))
      .where(
        and(
          eq(memoryEntries.parentId, entry.id),
          eq(memoryEntries.kind, 'reinforce'),
          eq(memoryEntries.status, 'active'),
          isNotNull(memoryEntries.deletedAt),
        ),
      )
      .orderBy(asc(memoryEntries.createdAt), asc(memoryEntries.id))
    deletedChildren = rows.map((row) => childFromRow(row.entry, row.title))
  }
  const reinforceCount = entry.kind === 'quote' ? await activeReinforceCount(db, entry.id) : 0
  const view: MemoryEntryView = {
    id: Number(entry.id),
    kind: entry.kind as MemoryKind,
    status: entry.status as MemoryStatus | null,
    parentId: entry.parentId === null ? null : Number(entry.parentId),
    scope: entry.scope === null ? null : (entry.scope as MemoryScope),
    content: entry.content,
    background: entry.background,
    exposition: entry.exposition,
    sourceEventId: Number(entry.sourceEventId),
    sourceTaskId: Number(entry.sourceTaskId),
    sourceTaskTitle: taskRow?.title ?? null,
    sourceText: entry.sourceText,
    sourceUserId: entry.sourceUserId === null ? null : Number(entry.sourceUserId),
    reinforceCount,
    createdAt: Number(entry.createdAt),
    updatedAt: Number(entry.updatedAt),
    deletedAt: deletedAt === null ? null : Number(deletedAt),
    selfDeleted,
    deletedReason,
    firstRecalledAt: entry.firstRecalledAt === null ? null : Number(entry.firstRecalledAt),
    firstRecalledTaskId:
      entry.firstRecalledTaskId === null ? null : Number(entry.firstRecalledTaskId),
    lastRecalledAt: entry.lastRecalledAt === null ? null : Number(entry.lastRecalledAt),
    lastRecalledTaskId: entry.lastRecalledTaskId === null ? null : Number(entry.lastRecalledTaskId),
  }
  return {
    entry: view,
    children,
    deletedChildren,
    parent,
    source: {
      eventId: Number(entry.sourceEventId),
      taskId: Number(entry.sourceTaskId),
      taskTitle: taskRow?.title ?? null,
      text: entry.sourceText,
      userId: entry.sourceUserId === null ? null : Number(entry.sourceUserId),
      createdAt: eventRow ? Number(eventRow.createdAt) : Number(entry.createdAt),
    },
  }
}

export interface DeleteMemoryInput {
  author: MemoryAuthor
  actor: MemoryActor
  id: number
}
/**
 * 删除 / 恢复的范围判定共用；恢复额外允许普通 Agent 撤销容量淘汰。
 * 普通 Agent 只能恢复 `evicted`；人工删除 / 父条不可用仍只限负责人或特权 Agent。
 */
async function assertCanManageMemory(
  db: ServerOrm,
  entry: MemoryRow,
  parent: MemoryRow | undefined,
  actor: MemoryActor,
  author: MemoryAuthor,
  action: 'delete' | 'restore',
  deletedReason: MemoryDeletedReason | null = null,
): Promise<void> {
  const messages =
    action === 'delete'
      ? { agent: '普通智能体不能删除记忆，请改用遗忘', denied: '你没有权限删除这条记忆' }
      : {
          agent: '普通智能体只能恢复系统自动淘汰的记忆，请让负责人在客户端操作',
          denied: '你没有权限恢复这条记忆',
        }
  if (actor.isSuperAdmin) return
  if (author.type === 'agent') {
    const privileged =
      author.id !== null &&
      author.taskId !== null &&
      (await isPrivilegedExecutor(db, { type: 'agent', id: author.id, taskId: author.taskId }))
    // 特权 Agent 只过「门」；删 / 恢复哪条仍走下方范围检查（actor.userId = 任务负责人）。
    // 普通 Agent 只能撤销容量淘汰；人工删除仍要走负责人。
    if (!privileged && (action !== 'restore' || deletedReason !== 'evicted'))
      permissionDenied(messages.agent)
  }
  const source = entry.kind === 'quote' ? entry : parent
  if (!source) permissionDenied(messages.denied)
  if (source.scope === 'user') {
    if (Number(source.userId) === actor.userId) return
    permissionDenied(messages.denied)
  }
  if (await canReadTeam(db, actor, Number(source.teamId))) return
  permissionDenied(messages.denied)
}
export async function deleteMemoryEntry(
  db: ServerOrm,
  input: DeleteMemoryInput,
): Promise<Record<string, never>> {
  const entry = await loadEntryRow(db, input.id)
  if (!entry) notFound(input.id)
  if (entry.kind === 'forgot') throw new RpcError('MEMORY_NOT_DELETABLE', '遗忘记录不提供删除')
  if (entry.deletedAt !== null) return {}
  const parent = entry.parentId === null ? undefined : await loadEntryRow(db, entry.parentId)
  await assertCanManageMemory(db, entry, parent, input.actor, input.author, 'delete')
  const now = Date.now()
  await db.transaction(async (tx) => {
    await tx
      .update(memoryEntries)
      .set({ deletedAt: now, deletedByUserId: input.actor.userId, updatedAt: now })
      .where(eq(memoryEntries.id, entry.id))
    if (entry.kind === 'reinforce' && entry.parentId !== null && entry.status === 'active')
      await recomputeParentStatus(tx, entry.parentId)
  })
  return {}
}

export interface RestoreMemoryInput {
  author: MemoryAuthor
  actor: MemoryActor
  id: number
}
export interface RestoredMemory {
  id: number
  kind: MemoryKind
  status: MemoryStatus
}

/**
 * 恢复一条已生效的软删记忆：只清 deletedAt / deletedByUserId，不新建、不改来源。
 * - 强化先判父条可用（已删 / 已遗忘 → MEMORY_TARGET_GONE），再判幂等；
 * - 冲突预检查严格镜像部分唯一索引（quote_event_text / child_event / reinforce_task）；
 * - 恢复 quote / reinforce 时撤回容量驱逐留痕（active、未删、正文为空的 forgot）；
 * - 普通 Agent 只能恢复 `evicted`，范围仍按任务负责人 / 团队权限判定；
 * - 不做容量检查、不淘汰别的记忆；容量仍只在 accept 时执行。
 */
export async function restoreMemoryEntry(
  db: ServerOrm,
  input: RestoreMemoryInput,
): Promise<RestoredMemory> {
  const now = Date.now()
  return db.transaction(async (tx) => {
    const entry = await loadEntryRow(tx, input.id)
    if (!entry) notFound(input.id)
    const kind = entry.kind as MemoryKind
    const parent = entry.parentId === null ? undefined : await loadEntryRow(tx, entry.parentId)
    if (kind === 'reinforce') {
      // 遗忘优先于删除：遗忘的父条本身不能恢复，不能提示「先恢复所属记忆」。
      // 父条被遗忘时子条会级联置为 forgotten，所以在状态判断之前先看父条。
      if (parent?.status === 'forgotten')
        throw new RpcError('MEMORY_TARGET_GONE', '所属记忆已被遗忘，无法恢复')
    }
    if (!isEffectiveTarget(kind, entry.status))
      throw new RpcError('MEMORY_TARGET_INVALID', '只有已生效且被删除的记忆可以恢复')
    if (kind === 'reinforce' && (!parent || parent.deletedAt !== null))
      throw new RpcError('MEMORY_TARGET_GONE', '所属记忆已删除，请先恢复所属记忆')
    // 删除原因在事务内取；权限判定仍走外层连接（与 delete 一致）。
    const deletedReason = await deletedReasonOf(tx, entry, parent)
    await assertCanManageMemory(
      db,
      entry,
      parent,
      input.actor,
      input.author,
      'restore',
      deletedReason,
    )
    if (entry.deletedAt === null)
      return { id: Number(entry.id), kind, status: entry.status as MemoryStatus }
    if (kind === 'quote') {
      // 镜像 idx_memoryEntries_quote_event_text：同评论同原话已有记忆时不能恢复。
      const [sameQuote] = await tx
        .select({ id: memoryEntries.id })
        .from(memoryEntries)
        .where(
          and(
            eq(memoryEntries.kind, 'quote'),
            eq(memoryEntries.sourceEventId, entry.sourceEventId),
            eq(memoryEntries.sourceText, entry.sourceText),
            isNull(memoryEntries.deletedAt),
            ne(memoryEntries.status, 'forgotten'),
          ),
        )
        .limit(1)
      if (sameQuote)
        throw new RpcError('MEMORY_EVENT_DUPLICATE', '该评论的这句原话已有记忆，无法恢复旧记录')
      await tx
        .update(memoryEntries)
        .set({ deletedAt: null, deletedByUserId: null, updatedAt: now })
        .where(eq(memoryEntries.id, entry.id))
      // 撤回容量驱逐留痕；留着会挡住以后正常的 forget，也会被当成「已在遗忘流程里」。
      await withdrawEvictionTrace(tx, Number(entry.id), input.actor.userId, now)
      return { id: Number(entry.id), kind, status: entry.status as MemoryStatus }
    }
    const parentId = Number(entry.parentId)
    if ((await activeReinforceCount(tx, parentId)) >= MEMORY_MAX_REINFORCES)
      throw new RpcError('MEMORY_REINFORCE_LIMIT', '这条记忆已有 5 条强化，无法恢复')
    // 镜像 idx_memoryEntries_child_event：(sourceEventId, parentId) 唯一，覆盖 reinforce 与 forgot。
    const [sameEvent] = await tx
      .select({ id: memoryEntries.id })
      .from(memoryEntries)
      .where(
        and(
          inArray(memoryEntries.kind, ['reinforce', 'forgot']),
          eq(memoryEntries.parentId, parentId),
          eq(memoryEntries.sourceEventId, entry.sourceEventId),
          isNull(memoryEntries.deletedAt),
        ),
      )
      .limit(1)
    if (sameEvent)
      throw new RpcError('MEMORY_EVENT_DUPLICATE', '该来源已用于这条记忆的强化或遗忘记录，无法恢复')
    // 镜像 idx_memoryEntries_reinforce_task：(parentId, sourceTaskId) 唯一，排除 forgotten。
    const [sameTask] = await tx
      .select({ id: memoryEntries.id })
      .from(memoryEntries)
      .where(
        and(
          eq(memoryEntries.kind, 'reinforce'),
          eq(memoryEntries.parentId, parentId),
          eq(memoryEntries.sourceTaskId, entry.sourceTaskId),
          isNull(memoryEntries.deletedAt),
          ne(memoryEntries.status, 'forgotten'),
        ),
      )
      .limit(1)
    if (sameTask)
      throw new RpcError('MEMORY_REINFORCE_DUPLICATE', '同一任务已重新强化这条记忆，无法恢复旧强化')
    await tx
      .update(memoryEntries)
      .set({ deletedAt: null, deletedByUserId: null, updatedAt: now })
      .where(eq(memoryEntries.id, entry.id))
    // 恢复被容量淘汰的强化时也撤回留痕；否则会挡住以后正常的 forget。
    await withdrawEvictionTrace(tx, Number(entry.id), input.actor.userId, now)
    if (parent?.status === 'unverified')
      await tx
        .update(memoryEntries)
        .set({ status: 'verified', updatedAt: now })
        .where(eq(memoryEntries.id, parent.id))
    return { id: Number(entry.id), kind, status: entry.status as MemoryStatus }
  })
}

export async function listEffectiveMemories(
  db: ServerOrm,
  input: { userId: number | null; teamId: number | null },
): Promise<EffectiveMemoryGroup[]> {
  const targets: ScopeTarget[] = []
  if (input.userId !== null) targets.push({ scope: 'user', scopeId: input.userId })
  if (input.teamId !== null) targets.push({ scope: 'team', scopeId: input.teamId })
  const groups: EffectiveMemoryGroup[] = []
  for (const target of targets) {
    const scopeCondition =
      target.scope === 'team'
        ? eq(memoryEntries.teamId, target.scopeId)
        : eq(memoryEntries.userId, target.scopeId)
    const quotes = await db
      .select()
      .from(memoryEntries)
      .where(
        and(
          eq(memoryEntries.kind, 'quote'),
          eq(memoryEntries.scope, target.scope),
          scopeCondition,
          inArray(memoryEntries.status, ['unverified', 'verified']),
          isNull(memoryEntries.deletedAt),
        ),
      )
    const quoteIds = quotes.map((quote) => Number(quote.id))
    const reinforces =
      quoteIds.length === 0
        ? []
        : await db
            .select()
            .from(memoryEntries)
            .where(
              and(
                eq(memoryEntries.kind, 'reinforce'),
                eq(memoryEntries.status, 'active'),
                isNull(memoryEntries.deletedAt),
                inArray(memoryEntries.parentId, quoteIds),
              ),
            )
            .orderBy(asc(memoryEntries.id))
    const byParent = new Map<number, EffectiveReinforce[]>()
    for (const reinforce of reinforces) {
      const list = byParent.get(Number(reinforce.parentId)) ?? []
      list.push({
        id: Number(reinforce.id),
        content: reinforce.content,
        exposition: reinforce.exposition,
      })
      byParent.set(Number(reinforce.parentId), list)
    }
    const memories: EffectiveMemory[] = quotes.map((quote) => ({
      id: Number(quote.id),
      status: quote.status as MemoryStatus,
      content: quote.content,
      exposition: quote.exposition,
      reinforces: byParent.get(Number(quote.id)) ?? [],
    }))
    memories.sort(
      (left, right) => right.reinforces.length - left.reinforces.length || left.id - right.id,
    )
    groups.push({ scope: target.scope, memories })
  }
  return groups
}
export function renderEffectiveMemory(groups: readonly EffectiveMemoryGroup[]): string {
  const blocks: string[] = []
  for (const group of groups) {
    if (group.memories.length === 0) continue
    const lines: string[] = []
    lines.push(`<memory_scope scope=${DQ}${group.scope}${DQ}>`)
    for (const memory of group.memories) {
      lines.push(`  <memory id=${DQ}${memory.id}${DQ} status=${DQ}${memory.status}${DQ}>`)
      lines.push(`    <content>${memory.content}</content>`)
      lines.push(`    <exposition>${memory.exposition}</exposition>`)
      for (const reinforce of memory.reinforces) {
        lines.push(`    <reinforce id=${DQ}${reinforce.id}${DQ}>`)
        lines.push(`      <content>${reinforce.content}</content>`)
        lines.push(`      <exposition>${reinforce.exposition}</exposition>`)
        lines.push('    </reinforce>')
      }
      lines.push('  </memory>')
    }
    lines.push('</memory_scope>')
    blocks.push(lines.join(NL))
  }
  return blocks.join(NL)
}
export async function renderSessionMemory(
  db: ServerOrm,
  input: { userId: number | null; teamId: number | null },
): Promise<string> {
  return renderEffectiveMemory(await listEffectiveMemories(db, input))
}
