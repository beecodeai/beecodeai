/**
 * 记忆条目的管理动作：人工删除与恢复，以及两者的权限范围判定。
 */
import { and, eq, inArray, isNull, ne } from 'drizzle-orm'
import type { ServerDbHandle, ServerOrm } from '../db/database.js'
import { memoryEntries } from '../db/schema.js'
import { RpcError } from '../errors.js'
import { canReadTeam } from '../repo-visibility.js'
import { isPrivilegedExecutor } from '../request-author-context.js'
import {
  type DeleteMemoryInput,
  isEffectiveTarget,
  MEMORY_MAX_REINFORCES,
  type MemoryActor,
  type MemoryAuthor,
  type MemoryDeletedReason,
  type MemoryKind,
  type MemoryRow,
  type MemoryStatus,
  notFound,
  permissionDenied,
  type RestoredMemory,
  type RestoreMemoryInput,
} from './memory-entry-model.js'
import {
  activeReinforceCount,
  deletedReasonOf,
  loadEntryRow,
  recomputeParentStatus,
  withdrawEvictionTrace,
} from './memory-entry-store.js'

/**
 * 删除 / 恢复的范围判定共用；恢复额外允许普通 Agent 撤销容量淘汰。
 * 普通 Agent 只能恢复 `evicted`；人工删除 / 父条不可用仍只限负责人或特权 Agent。
 */
async function assertCanManageMemory(
  db: ServerDbHandle,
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
    // 删除原因与权限判定都在事务内取：主机版单连接下，事务里再走池会占满唯一连接。
    const deletedReason = await deletedReasonOf(tx, entry, parent)
    await assertCanManageMemory(
      tx,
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
