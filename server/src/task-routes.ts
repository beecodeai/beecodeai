import { and, count, desc, eq, exists, gt, inArray, lt, lte, ne, or, sql } from 'drizzle-orm'
import { z } from 'zod'
import { assertActiveAgentIds } from './active-agents.js'
import { parseAttachmentRef } from './attachment-ref.js'
import { IdSchema, objectNotFound, parse, type Register, taskRow } from './business-shared.js'
import {
  attachments,
  repos,
  taskEvents as taskEventsTable,
  taskReadStates,
  tasks,
} from './db/schema.js'
import { extractAttachmentRefs } from './markdown-attachments.js'
import { extractMentions } from './markdown-mentions.js'
import {
  DEFAULT_PAGE_SIZE,
  decodePageCursor,
  encodePageCursor,
  MAX_PAGE_SIZE,
} from './page-cursor.js'
import { enrichPullRequestLinks } from './pull-request-links.js'
import { recurringCursor } from './recurrence.js'
import {
  computeMentionFilter,
  filterMentions,
  requireRepoReadActor,
  resolveRepoReadActor,
  taskReadTarget,
  visibleRepoIds,
} from './repo-visibility.js'
import { resolveRequestAuthor } from './request-author-context.js'
import { RpcError, type RpcHandler } from './rpc.js'
import { enqueueSearchRefresh } from './search/search-outbox.js'
import { lockTaskRows, recordTaskEvent, type TaskTransaction, taskEventRow } from './task-events.js'

async function assertValidParentLink(
  tx: TaskTransaction,
  taskId: number,
  parentTaskId: number | null,
): Promise<void> {
  if (parentTaskId === null) {
    const [target] = await lockTaskRows(tx, [taskId])
    if (!target) objectNotFound('task', taskId)
    return
  }
  if (parentTaskId === taskId)
    throw new RpcError('InvalidParams', 'A task cannot be its own parent')
  const chain: number[] = []
  const seen = new Set<number>([taskId])
  let cursor: number | null = parentTaskId
  while (cursor !== null) {
    if (seen.has(cursor))
      throw new RpcError('InvalidParams', 'The parent relationship would create a cycle')
    if (chain.length >= 1000) throw new RpcError('InvalidParams', 'The parent chain is too deep')
    seen.add(cursor)
    chain.push(cursor)
    const [row] = await tx
      .select({ parentTaskId: tasks.parentTaskId })
      .from(tasks)
      .where(eq(tasks.id, cursor))
      .limit(1)
    if (!row) throw new RpcError('InvalidParams', 'Parent task not found')
    cursor = row.parentTaskId
  }
  const locked = await lockTaskRows(tx, [taskId, ...chain])
  const byId = new Map(locked.map((task) => [task.id, task]))
  if (!byId.has(taskId)) objectNotFound('task', taskId)
  const parent = byId.get(parentTaskId)
  if (!parent) throw new RpcError('InvalidParams', 'Parent task not found')
  if (parent.status !== 'open') throw new RpcError('InvalidParams', 'Parent task is not open')
  const recheck = new Set<number>([taskId])
  let node = parent
  while (true) {
    if (recheck.has(node.id))
      throw new RpcError('InvalidParams', 'The parent relationship would create a cycle')
    recheck.add(node.id)
    if (node.parentTaskId === null) break
    if (node.parentTaskId === taskId)
      throw new RpcError('InvalidParams', 'The parent relationship would create a cycle')
    const next = byId.get(node.parentTaskId)
    if (!next) throw new RpcError('InvalidParams', 'The parent relationship changed concurrently')
    node = next
  }
}

const taskCreate: RpcHandler = async (ctx, raw) => {
  const input = parse(
    z.object({
      repoId: IdSchema,
      title: z.string().trim().min(1),
      description: z.string().optional(),
      parentTaskId: z.number().int().positive().nullable().optional(),
      isRecurring: z.boolean().optional(),
      recurrenceRule: z.string().nullable().optional(),
      dtstart: z.number().int().nullable().optional(),
      recurringAgentIds: z.array(IdSchema).optional(),
    }),
    raw,
  )
  const author = await resolveRequestAuthor(ctx)
  const at = Date.now()
  const description = input.description ?? ''
  const mentions = extractMentions(description)
  // D8：只并入 actor 可读的 repo/credential 引用；internal 下无可剔除（行为不变）。
  const actor = await resolveRepoReadActor(ctx)
  const readableMentions = filterMentions(
    mentions,
    actor ? await computeMentionFilter(ctx.deps.db.orm, actor, mentions) : undefined,
  )
  const attachmentIds = [...extractAttachmentRefs(description)]
    .map((ref) => parseAttachmentRef(ref).id)
    .sort()
  const isRecurring = input.isRecurring ?? false
  const recurrenceRule = isRecurring ? (input.recurrenceRule ?? null) : null
  const dtstart = isRecurring ? (input.dtstart ?? null) : null
  const task = await ctx.deps.committedChanges.transaction(ctx.deps.db.orm, async (tx, changes) => {
    const [repo] = await tx
      .select()
      .from(repos)
      .where(eq(repos.id, input.repoId))
      .limit(1)
      .for('update')
    if (!repo || repo.repoType === 'systemTest' || repo.deletedAt !== null)
      objectNotFound('repo', input.repoId)
    if (isRecurring) await assertActiveAgentIds(tx, input.recurringAgentIds ?? [])
    const claimed =
      attachmentIds.length === 0
        ? []
        : await tx
            .select()
            .from(attachments)
            .where(inArray(attachments.id, attachmentIds))
            .orderBy(attachments.id)
            .for('update')
    const byId = new Map(claimed.map((attachment) => [attachment.id, attachment]))
    for (const attachmentId of attachmentIds) {
      if (!byId.has(attachmentId)) objectNotFound('attachment', attachmentId)
    }
    const [created] = await tx
      .insert(tasks)
      .values({
        repoId: input.repoId,
        title: input.title,
        description,
        parentTaskId: input.parentTaskId ?? null,
        status: 'open',
        createdAt: at,
        updatedAt: at,
        isRecurring,
        recurrenceRule,
        dtstart,
        recurringAgentIds: isRecurring ? [...new Set(input.recurringAgentIds ?? [])] : [],
        nextRunAt: recurringCursor({ enabled: isRecurring, recurrenceRule, dtstart }),
        credentialIds: readableMentions.credentialIds,
        referencedRepoIds: readableMentions.repoIds,
      })
      .returning()
    if (!created) throw new Error('Task insert returned no row')
    await assertValidParentLink(tx, created.id, input.parentTaskId ?? null)
    await enqueueSearchRefresh(tx, 'task', created.id, at)
    if (attachmentIds.length > 0)
      await tx
        .update(attachments)
        .set({ taskId: sql`COALESCE(${attachments.taskId}, ${created.id})` })
        .where(inArray(attachments.id, attachmentIds))
    await recordTaskEvent(tx, { taskId: created.id, type: 'task_created', author, at }, changes)
    return (await lockTaskRows(tx, [created.id]))[0] ?? created
  })
  ctx.deps.coordinator.wakeTask(task.id)
  return taskRow(task)
}

const taskMarkReadThrough: RpcHandler = async (ctx, raw) => {
  const input = parse(
    z.object({ taskId: IdSchema, eventId: z.number().int().positive() }).strict(),
    raw,
  )
  const userId = ctx.humanPrincipal?.userId
  if (!userId) throw new RpcError('AuthenticationRequired', 'Human authentication is required')
  const [task] = await ctx.deps.db.orm
    .select({ lastEventId: tasks.lastEventId })
    .from(tasks)
    .where(eq(tasks.id, input.taskId))
    .limit(1)
  if (!task) objectNotFound('task', input.taskId)
  const [event] = await ctx.deps.db.orm
    .select({ id: taskEventsTable.id })
    .from(taskEventsTable)
    .where(and(eq(taskEventsTable.id, input.eventId), eq(taskEventsTable.taskId, input.taskId)))
    .limit(1)
  if (!event || input.eventId > (task.lastEventId ?? 0))
    throw new RpcError('InvalidParams', 'eventId is not valid for task')
  const [row] = await ctx.deps.db.orm
    .insert(taskReadStates)
    .values({ userId, taskId: input.taskId, lastReadEventId: input.eventId, updatedAt: Date.now() })
    .onConflictDoUpdate({
      target: [taskReadStates.userId, taskReadStates.taskId],
      set: {
        lastReadEventId: sql`GREATEST(${taskReadStates.lastReadEventId}, ${input.eventId})`,
        updatedAt: Date.now(),
      },
    })
    .returning({ lastReadEventId: taskReadStates.lastReadEventId })
  return { taskId: input.taskId, lastReadEventId: row?.lastReadEventId ?? input.eventId }
}

export const taskGet: RpcHandler = async (ctx, raw) => {
  const input = parse(z.object({ id: z.number().int().positive() }), raw)
  const [task] = await ctx.deps.db.orm.select().from(tasks).where(eq(tasks.id, input.id)).limit(1)
  if (!task) objectNotFound('task', input.id)
  const [parent] =
    task.parentTaskId === null
      ? []
      : await ctx.deps.db.orm
          .select({ title: tasks.title, repoId: tasks.repoId })
          .from(tasks)
          .where(eq(tasks.id, task.parentTaskId))
          .limit(1)
  // 逐引用渲染：父任务不可读（且非该父的直接子任务的父 executor）⇒ parentTitle=null，不泄露标题。
  let parentTitle: string | null = null
  if (parent) {
    const actor = await requireRepoReadActor(ctx)
    const visible = await visibleRepoIds(ctx.deps.db.orm, actor)
    if (visible.has(Number(parent.repoId))) parentTitle = String(parent.title)
  }
  const result = { ...taskRow(task), parentTitle }
  if (!ctx.humanPrincipal) return result
  const [read] = await ctx.deps.db.orm
    .select({ lastReadEventId: taskReadStates.lastReadEventId })
    .from(taskReadStates)
    .where(
      and(
        eq(taskReadStates.userId, ctx.humanPrincipal.userId),
        eq(taskReadStates.taskId, input.id),
      ),
    )
    .limit(1)
  return { ...result, lastReadEventId: read?.lastReadEventId ?? 0 }
}

const taskList: RpcHandler = async (ctx, raw) => {
  const input = parse(
    z
      .object({
        repoId: IdSchema.optional(),
        repoIds: z.array(IdSchema).max(1000).optional(),
        status: z.enum(['open', 'closed']).optional(),
        isRecurring: z.boolean().optional(),
        limit: z.number().int().min(1).max(MAX_PAGE_SIZE).optional(),
        cursor: z.string().min(1).optional(),
      })
      .strict(),
    raw,
  )
  const actor = await requireRepoReadActor(ctx)
  const visible = [...(await visibleRepoIds(ctx.deps.db.orm, actor))]
  const conditions = [
    exists(
      ctx.deps.db.orm
        .select({ id: repos.id })
        .from(repos)
        .where(and(eq(repos.id, tasks.repoId), ne(repos.repoType, 'systemTest'))),
    ),
    // 查询期白名单下推（不可见库静默过滤，不破坏分页/total）。
    visible.length === 0 ? sql`false` : inArray(tasks.repoId, visible),
  ]
  if (input.repoId !== undefined && input.repoIds !== undefined)
    throw new RpcError('InvalidParams', 'repoId and repoIds cannot be combined')
  if (input.repoId !== undefined) conditions.push(eq(tasks.repoId, input.repoId))
  const repoIds = input.repoIds === undefined ? undefined : [...new Set(input.repoIds)].sort()
  if (repoIds !== undefined)
    conditions.push(repoIds.length === 0 ? sql`false` : inArray(tasks.repoId, repoIds))
  if (input.status !== undefined) conditions.push(eq(tasks.status, input.status))
  if (input.isRecurring !== undefined) conditions.push(eq(tasks.isRecurring, input.isRecurring))
  const paginated =
    input.limit !== undefined || input.cursor !== undefined || input.repoIds !== undefined
  if (!paginated) {
    const rows = await ctx.deps.db.orm
      .select()
      .from(tasks)
      .where(and(...conditions))
      .orderBy(desc(tasks.createdAt))
    if (!ctx.humanPrincipal || rows.length === 0) return { items: rows.map(taskRow) }
    const reads = await ctx.deps.db.orm
      .select({ taskId: taskReadStates.taskId, lastReadEventId: taskReadStates.lastReadEventId })
      .from(taskReadStates)
      .where(
        and(
          eq(taskReadStates.userId, ctx.humanPrincipal.userId),
          inArray(
            taskReadStates.taskId,
            rows.map((row) => row.id),
          ),
        ),
      )
    const readByTask = new Map(reads.map((read) => [read.taskId, read.lastReadEventId]))
    return {
      items: rows.map((row) => ({ ...taskRow(row), lastReadEventId: readByTask.get(row.id) ?? 0 })),
    }
  }
  const limit = input.limit ?? DEFAULT_PAGE_SIZE
  const filter = JSON.stringify({
    repoId: input.repoId ?? null,
    repoIds: repoIds ?? null,
    status: input.status ?? null,
    isRecurring: input.isRecurring ?? null,
  })
  const cursor = decodePageCursor(input.cursor, { kind: 'task-list', filter })
  if (cursor)
    conditions.push(
      or(
        lt(tasks.updatedAt, cursor.value),
        and(eq(tasks.updatedAt, cursor.value), lt(tasks.id, cursor.id)),
      )!,
    )
  const rows = await ctx.deps.db.orm
    .select()
    .from(tasks)
    .where(and(...conditions))
    .orderBy(desc(tasks.updatedAt), desc(tasks.id))
    .limit(limit + 1)
  const hasMore = rows.length > limit
  const pageRows = rows.slice(0, limit)
  const last = pageRows.at(-1)
  const totalConditions = cursor ? conditions.slice(0, -1) : conditions
  const [totalRow] = await ctx.deps.db.orm
    .select({ value: count() })
    .from(tasks)
    .where(and(...totalConditions))
  const readByTask = new Map<number, number>()
  if (ctx.humanPrincipal && pageRows.length > 0) {
    const reads = await ctx.deps.db.orm
      .select({ taskId: taskReadStates.taskId, lastReadEventId: taskReadStates.lastReadEventId })
      .from(taskReadStates)
      .where(
        and(
          eq(taskReadStates.userId, ctx.humanPrincipal.userId),
          inArray(
            taskReadStates.taskId,
            pageRows.map((row) => row.id),
          ),
        ),
      )
    for (const read of reads) readByTask.set(read.taskId, read.lastReadEventId)
  }
  return {
    items: pageRows.map((row) =>
      ctx.humanPrincipal
        ? { ...taskRow(row), lastReadEventId: readByTask.get(row.id) ?? 0 }
        : taskRow(row),
    ),
    nextCursor:
      hasMore && last
        ? encodePageCursor({ kind: 'task-list', filter, value: last.updatedAt, id: last.id })
        : null,
    hasMore,
    total: totalRow?.value ?? 0,
  }
}

/**
 * D7 逐引用渲染：child_event 内嵌子任务标题/阶段，调用方不可读该子任务时服务端脱敏，
 * 只留占位、去掉 workflowAction/oldStage/newStage（不泄露标题与阶段）。
 */
async function redactInvisibleChildEvents(
  ctx: Parameters<RpcHandler>[0],
  rows: Record<string, unknown>[],
): Promise<void> {
  const childTaskIds = [
    ...new Set(
      rows
        .filter((row) => row.type === 'child_event' && Number.isInteger(row.relatedTaskId))
        .map((row) => Number(row.relatedTaskId)),
    ),
  ]
  if (childTaskIds.length === 0) return
  const actor = await requireRepoReadActor(ctx)
  const visible = await visibleRepoIds(ctx.deps.db.orm, actor)
  const readable = new Map<number, boolean>()
  for (const childTaskId of childTaskIds) {
    const target = await taskReadTarget(ctx.deps.db.orm, childTaskId)
    readable.set(childTaskId, !target || visible.has(target.repoId))
  }
  for (const row of rows) {
    if (row.type !== 'child_event') continue
    if (readable.get(Number(row.relatedTaskId)) !== false) continue
    row.content = '[子任务] 工作流状态变更（无权限查看）'
    delete row.workflowAction
    delete row.oldStage
    delete row.newStage
  }
}

const taskEvents: RpcHandler = async (ctx, raw) => {
  const input = parse(
    z.object({
      taskId: z.number().int().positive(),
      afterEventId: z.number().int().min(0).optional(),
      throughEventId: z.number().int().min(0).optional(),
      limit: z.number().int().min(1).max(MAX_PAGE_SIZE).optional(),
    }),
    raw,
  )
  const afterEventId = input.afterEventId ?? 0
  if (input.throughEventId !== undefined && input.throughEventId < afterEventId)
    throw new RpcError('InvalidParams', 'throughEventId must not be before afterEventId')
  const limit =
    input.throughEventId === undefined ? input.limit : (input.limit ?? DEFAULT_PAGE_SIZE)
  let query = ctx.deps.db.orm
    .select()
    .from(taskEventsTable)
    .where(
      and(
        eq(taskEventsTable.taskId, input.taskId),
        gt(taskEventsTable.id, afterEventId),
        input.throughEventId === undefined
          ? undefined
          : lte(taskEventsTable.id, input.throughEventId),
      ),
    )
    .orderBy(taskEventsTable.id)
    .$dynamic()
  if (limit !== undefined) query = query.limit(limit + 1)
  const rows = await query
  const hasMore = limit !== undefined && rows.length > limit
  const pageRows = limit === undefined ? rows : rows.slice(0, limit)
  const nextAfterEventId = pageRows.at(-1)?.id ?? afterEventId
  const mappedRows = pageRows.map(taskEventRow)
  await redactInvisibleChildEvents(ctx, mappedRows)
  return {
    items: await enrichPullRequestLinks(ctx.deps.db.orm, mappedRows),
    ...(limit === undefined ? {} : { nextAfterEventId, hasMore }),
  }
}

const taskSetParent: RpcHandler = async (ctx, raw) => {
  const input = parse(
    z.object({
      id: z.number().int().positive(),
      parentTaskId: z.number().int().positive().nullable(),
    }),
    raw,
  )
  const task = await ctx.deps.committedChanges.transaction(ctx.deps.db.orm, async (tx) => {
    await assertValidParentLink(tx, input.id, input.parentTaskId)
    const [updated] = await tx
      .update(tasks)
      .set({ parentTaskId: input.parentTaskId })
      .where(eq(tasks.id, input.id))
      .returning()
    if (!updated) objectNotFound('task', input.id)
    return updated
  })
  return { id: task.id, parentTaskId: task.parentTaskId }
}

export function registerTaskRoutes(register: Register) {
  register('task/create', taskCreate)
  register('task/get', taskGet)
  register('task/markReadThrough', taskMarkReadThrough)
  register('task/list', taskList)
  register('task/getEvents', taskEvents)
  register('task/setParent', taskSetParent)
}
