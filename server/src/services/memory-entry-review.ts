/**
 * 记忆条目的审批：accept / reject，以及 accept 时的容量淘汰。
 */
import { and, asc, count, eq, inArray, isNotNull, isNull, notInArray, sql, sum } from 'drizzle-orm'
import { alias } from 'drizzle-orm/pg-core'
import type { ServerOrm } from '../db/database.js'
import { memoryEntries } from '../db/schema.js'
import { RpcError } from '../errors.js'
import type {
  EvictedMemory,
  MemoryDb,
  MemoryKind,
  MemoryScope,
  ReviewedMemory,
  ReviewMemoryInput,
  Tx,
} from './memory-entry-model.js'
import {
  assertAuthorCanWrite,
  isEffectiveQuoteStatus,
  isEffectiveTarget,
  MEMORY_MAX_REINFORCES,
  MEMORY_SCOPE_CAPACITY_TOKENS,
  notFound,
} from './memory-entry-model.js'
import {
  activeReinforceCount,
  loadEntryRow,
  loadTaskRow,
  recomputeParentStatus,
} from './memory-entry-store.js'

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
