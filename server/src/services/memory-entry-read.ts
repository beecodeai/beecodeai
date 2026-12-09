/**
 * 记忆条目的读取与注入：列表、详情，以及会话注入的渲染。
 */
import { and, asc, count, desc, eq, inArray, isNotNull, isNull, or } from 'drizzle-orm'
import type { ServerOrm } from '../db/database.js'
import { memoryEntries, taskEvents, tasks } from '../db/schema.js'
import { RpcError } from '../errors.js'
import { canReadTeam, type RepoReadActor, teamPermissionDenied } from '../repo-visibility.js'
import type {
  EffectiveMemory,
  EffectiveMemoryGroup,
  EffectiveReinforce,
  ListMemoryInput,
  MemoryChildView,
  MemoryDb,
  MemoryEntryLite,
  MemoryEntryView,
  MemoryGetResult,
  MemoryKind,
  MemoryRow,
  MemoryScope,
  MemoryStatus,
} from './memory-entry-model.js'
import { isEffectiveQuoteStatus, notFound } from './memory-entry-model.js'
import {
  activeReinforceCount,
  deletedReasonOf,
  loadEntryRow,
  loadTaskRow,
} from './memory-entry-store.js'

const DQ = String.fromCharCode(34)
const NL = String.fromCharCode(10)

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
