/**
 * 记忆条目的录入：新建 / 强化 / 遗忘草稿，以及确认提案时的引用计数。
 */
import { and, desc, eq, inArray, isNull, lt, ne, or, sql } from 'drizzle-orm'
import { parseAttachmentRef } from '../attachment-ref.js'
import type { ServerOrm } from '../db/database.js'
import { memoryEntries, taskEvents } from '../db/schema.js'
import { RpcError } from '../errors.js'
import { extractMentions } from '../markdown-mentions.js'
import {
  assertAuthorCanWrite,
  diceSimilarity,
  fieldLimit,
  isEffectiveQuoteStatus,
  isEffectiveTarget,
  MEMORY_BACKGROUND_MAX_TOKENS,
  MEMORY_CONTENT_MAX_TOKENS,
  MEMORY_EXPOSITION_MAX_TOKENS,
  MEMORY_SIMILARITY_MIN,
  MEMORY_SOURCE_TEXT_MAX_TOKENS,
  type MemoryKind,
  type RecordedMemory,
  type RecordMemoryInput,
  tokenCountOf,
} from './memory-entry-model.js'
import { loadEntryRow, loadEventRow, loadTaskRow } from './memory-entry-store.js'
import { memoryIdsOfAttachment } from './memory-recall.js'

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
