import {
  and,
  count,
  desc,
  eq,
  exists,
  gt,
  inArray,
  isNull,
  lt,
  lte,
  notExists,
  or,
  sql,
} from 'drizzle-orm'
import { z } from 'zod'
import { assertActiveAgentIds } from './active-agents.js'
import { assertOrphanAttachmentReadable } from './attachment-access.js'
import { parseAttachmentRef } from './attachment-ref.js'
import { assertAttachmentRefMatches } from './attachment-resolve.js'
import { recordAudit, requireAuditActor } from './audit.js'
import {
  IdSchema,
  numberArray,
  objectNotFound,
  parse,
  type Register,
  stamp,
  taskListRow,
} from './business-shared.js'
import { recordTaskChange } from './committed-changes.js'
import { judgeCredentialAccess } from './credential-access.js'
import {
  attachments,
  credentials,
  repos,
  sessions,
  taskEvents as taskEventsTable,
  tasks,
  taskUserStates,
  teams,
  users,
} from './db/schema.js'
import { userDisplayNames } from './human-projection.js'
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
  canReadTeam,
  isTaskOwnerCandidate,
  ownerAccessDeniedTaskIds,
  requireRepoReadActor,
  resolveReferencedRepoIds,
  resolveRepoReadActor,
  visibleTeamIds,
} from './repo-visibility.js'
import { resolveRequestAuthor } from './request-author-context.js'
import { assertTaskAccess, requireResourceActor } from './resource-access.js'
import { RpcError, type RpcHandler } from './rpc.js'
import { isIndexableAttachment } from './search/attachment-text.js'
import { enqueueSearchRefresh, enqueueSearchRefreshes } from './search/search-outbox.js'
import {
  activeUserIdsInOrder,
  assertAllowedTaskAgentIds,
  type TaskUserStateRow,
  taskUserSnapshot,
  upsertTaskUserState,
  userStateFields,
} from './task-collaboration.js'
import { mergeCredentialIds, resolveAuthorizableCredentialIds } from './task-credentials.js'
import { lockTaskRows, recordTaskEvent, type TaskTransaction, taskEventRow } from './task-events.js'

type ServerDb = Parameters<RpcHandler>[0]['deps']['db']['orm']

async function loadTaskUserStates(
  db: ServerDb,
  userId: number | null,
  taskIds: number[],
): Promise<Map<number, TaskUserStateRow>> {
  const result = new Map<number, TaskUserStateRow>()
  if (userId === null || taskIds.length === 0) return result
  const rows = await db
    .select({
      taskId: taskUserStates.taskId,
      lastReadEventId: taskUserStates.lastReadEventId,
      pinnedAt: taskUserStates.pinnedAt,
      watching: taskUserStates.watching,
      lastMentionEventId: taskUserStates.lastMentionEventId,
    })
    .from(taskUserStates)
    .where(and(eq(taskUserStates.userId, userId), inArray(taskUserStates.taskId, taskIds)))
  for (const row of rows) result.set(Number(row.taskId), row)
  return result
}

async function requiredTask(tx: TaskTransaction, taskId: number) {
  const [task] = await tx.select().from(tasks).where(eq(tasks.id, taskId)).limit(1)
  if (!task) objectNotFound('task', taskId)
  return task
}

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
  if (parentTaskId === taskId) throw new RpcError('InvalidParams', '任务不能作为自己的父任务')
  const chain: number[] = []
  const seen = new Set<number>([taskId])
  let cursor: number | null = parentTaskId
  while (cursor !== null) {
    if (seen.has(cursor)) throw new RpcError('InvalidParams', '父任务关系会形成循环')
    if (chain.length >= 1000) throw new RpcError('InvalidParams', '父任务层级过深')
    seen.add(cursor)
    chain.push(cursor)
    const [row] = await tx
      .select({ parentTaskId: tasks.parentTaskId })
      .from(tasks)
      .where(eq(tasks.id, cursor))
      .limit(1)
    if (!row) throw new RpcError('InvalidParams', '父任务不存在')
    cursor = row.parentTaskId
  }
  const locked = await lockTaskRows(tx, [taskId, ...chain])
  const byId = new Map(locked.map((task) => [task.id, task]))
  if (!byId.has(taskId)) objectNotFound('task', taskId)
  const parent = byId.get(parentTaskId)
  if (!parent) throw new RpcError('InvalidParams', '父任务不存在')
  if (parent.status !== 'open') throw new RpcError('InvalidParams', '父任务已关闭')
  const recheck = new Set<number>([taskId])
  let node = parent
  while (true) {
    if (recheck.has(node.id)) throw new RpcError('InvalidParams', '父任务关系会形成循环')
    recheck.add(node.id)
    if (node.parentTaskId === null) break
    if (node.parentTaskId === taskId) throw new RpcError('InvalidParams', '父任务关系会形成循环')
    const next = byId.get(node.parentTaskId)
    if (!next) throw new RpcError('InvalidParams', '父任务关系已被并发修改')
    node = next
  }
}

/**
 * 任务归属解析（创建）：teamId 与 repoId 至少给一个。
 * repoId 存在时 teamId 可省略、由库推导；显式 teamId 与库不一致 -> RepoNotInTeam；
 * 无库任务必须显式给 teamId。校验只在这里做一次。
 */
async function resolveCreatePlacement(
  tx: TaskTransaction,
  actor: Awaited<ReturnType<typeof resolveRepoReadActor>>,
  input: { teamId?: number | undefined; repoId?: number | null | undefined },
): Promise<{ teamId: number; repoId: number | null }> {
  const hasRepo = input.repoId !== undefined && input.repoId !== null
  if (input.teamId === undefined && !hasRepo)
    throw new RpcError('InvalidParams', '必须提供 teamId 或 repoId')
  let repo: typeof repos.$inferSelect | undefined
  if (hasRepo) {
    ;[repo] = await tx
      .select()
      .from(repos)
      .where(eq(repos.id, input.repoId as number))
      .limit(1)
      .for('update')
    if (!repo || repo.deletedAt !== null) objectNotFound('repo', input.repoId as number)
  }
  const teamId = input.teamId ?? (repo ? Number(repo.teamId) : undefined)
  if (teamId === undefined) throw new RpcError('InvalidParams', '无库任务必须提供 teamId')
  if (repo && Number(repo.teamId) !== teamId)
    throw new RpcError('RepoNotInTeam', '目标代码库不属于该任务团队')
  if (!actor) throw new RpcError('AuthenticationRequired', '需要登录')
  const [team] = await tx
    .select({ id: teams.id })
    .from(teams)
    .where(eq(teams.id, teamId))
    .limit(1)
    .for('update')
  if (!team) throw new RpcError('InvalidParams', '团队不存在')
  if (!(await canReadTeam(tx, actor, teamId)))
    throw new RpcError('PermissionDenied', '你没有权限在该团队创建任务')
  return { teamId, repoId: repo ? Number(repo.id) : null }
}

const taskCreate: RpcHandler = async (ctx, raw) => {
  const input = parse(
    z.object({
      // teamId 与 repoId 至少给一个；给 repoId 时 teamId 可省略（由库推导）
      teamId: IdSchema.optional(),
      repoId: IdSchema.nullable().optional(),
      title: z.string().trim().min(1),
      description: z.string().optional(),
      // 仅重复任务创建时由客户端显式传入；普通任务不传，由服务端播种本库自动授权。
      credentialIds: z.array(IdSchema).optional(),
      parentTaskId: z.number().int().positive().nullable().optional(),
      sourceEventId: IdSchema.optional(),
      isRecurring: z.boolean().optional(),
      recurrenceRule: z.string().nullable().optional(),
      dtstart: z.number().int().nullable().optional(),
      recurringAgentIds: z.array(IdSchema).optional(),
    }),
    raw,
  )
  const author = await resolveRequestAuthor(ctx)
  const actor = await resolveRepoReadActor(ctx)
  const actorUserId = actor?.userId ?? null
  const at = Date.now()
  const description = input.description ?? ''
  const mentions = extractMentions(description)
  const attachmentRefs = [...extractAttachmentRefs(description)]
    .map((ref) => ({ ref, ...parseAttachmentRef(ref) }))
    .sort((a, b) => a.id - b.id)
  const attachmentIds = attachmentRefs.map((item) => item.id)
  const isRecurring = input.isRecurring ?? false
  const recurrenceRule = isRecurring ? (input.recurrenceRule ?? null) : null
  const dtstart = isRecurring ? (input.dtstart ?? null) : null
  const sourceEventId = input.sourceEventId ?? null
  const task = await ctx.deps.committedChanges.transaction(ctx.deps.db.orm, async (tx, changes) => {
    const placement = await resolveCreatePlacement(tx, actor, input)
    const teamId = placement.teamId
    // Agent 建任务必须锚定触发它的事件；负责人 = 事件 @ 的在岗成员，没 @ 则当前在岗 executor。
    if (author.type === 'agent') {
      if (sourceEventId === null)
        throw new RpcError('InvalidParams', 'Agent 创建任务必须锚定触发事件（--source-event）')
      const [sourceEvent] = await tx
        .select()
        .from(taskEventsTable)
        .where(eq(taskEventsTable.id, sourceEventId))
        .limit(1)
      if (!sourceEvent || Number(sourceEvent.taskId) !== author.taskId)
        throw new RpcError('TASK_SOURCE_EVENT_INVALID', '锚定事件不存在或不属于当前任务', {
          sourceEventId,
        })
      const [authorTask] = await lockTaskRows(tx, [author.taskId])
      if (!authorTask) objectNotFound('task', author.taskId)
      const mentioned = extractMentions(sourceEvent.content ?? '').agentIds
      const eligible =
        mentioned.length > 0
          ? mentioned.filter((agentId) => authorTask.agentIds.includes(agentId))
          : authorTask.executorAgentId !== null &&
              authorTask.agentIds.includes(authorTask.executorAgentId)
            ? [authorTask.executorAgentId]
            : []
      if (!eligible.includes(author.id))
        throw new RpcError(
          'TASK_CREATE_NOT_ALLOWED',
          '你不是该锚定事件指定的负责人，不能创建任务',
          {
            sourceEventId,
            eligible,
          },
        )
    }
    if (isRecurring) {
      await assertActiveAgentIds(tx, input.recurringAgentIds ?? [])
      await assertAllowedTaskAgentIds(tx, {
        actor,
        teamId,
        memberIds: [],
        agentIds: input.recurringAgentIds ?? [],
      })
    }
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
    for (const item of attachmentRefs) {
      const attachment = byId.get(item.id)
      if (!attachment) objectNotFound('attachment', item.id)
      assertAttachmentRefMatches(attachment, item)
    }
    // 防冒领：孤儿附件首次认领必须是创建者或超管（已挂附件跳过，跨任务引用照旧）。
    if (!actor) throw new RpcError('AuthenticationRequired', '需要登录')
    for (const attachment of claimed) assertOrphanAttachmentReadable(attachment, actor)
    const mentionedUserIds = await activeUserIdsInOrder(tx, mentions.userIds)
    const firstMentionUserId = mentionedUserIds[0]
    // 负责人创建时留空：描述 @ 了本库成员才写该成员，否则等首次引入 Agent 时推断。
    const ownerUserId =
      firstMentionUserId !== undefined &&
      (await isTaskOwnerCandidate(tx, teamId, firstMentionUserId))
        ? firstMentionUserId
        : null
    const createdByUserId = author.type === 'user' ? author.id : actorUserId
    // 描述不声明凭证（Boss 218140/218141）：描述里出现的凭证 mention 一律忽略，当普通文本。
    // 显式集合仅 user 可设（与「评论声明凭证」同规则）；未传 → 仅按团队 autoMaterialize 播种，不再看代码库。
    if (input.credentialIds !== undefined && author.type !== 'user')
      throw new RpcError('PermissionDenied', '只有用户可以设置任务凭证')
    const explicitCredentialIds =
      input.credentialIds === undefined
        ? null
        : await resolveAuthorizableCredentialIds(tx, {
            taskId: null,
            ids: input.credentialIds,
            actor,
          })
    const autoCredentialIds =
      explicitCredentialIds === null
        ? (
            await tx
              .select({ id: credentials.id })
              .from(credentials)
              .where(
                and(
                  eq(credentials.teamId, teamId),
                  eq(credentials.autoMaterialize, true),
                  isNull(credentials.deletedAt),
                ),
              )
          ).map((row) => Number(row.id))
        : []
    const credentialIds = explicitCredentialIds ?? autoCredentialIds
    const [created] = await tx
      .insert(tasks)
      .values({
        repoId: placement.repoId,
        teamId,
        ownerUserId,
        createdByUserId,
        title: input.title,
        description,
        parentTaskId: input.parentTaskId ?? null,
        sourceEventId: author.type === 'agent' ? sourceEventId : null,
        status: 'open',
        createdAt: at,
        updatedAt: at,
        isRecurring,
        recurrenceRule,
        dtstart,
        recurringAgentIds: isRecurring ? [...new Set(input.recurringAgentIds ?? [])] : [],
        nextRunAt: recurringCursor({ enabled: isRecurring, recurrenceRule, dtstart }),
        credentialIds,
        referencedRepoIds: await resolveReferencedRepoIds(tx, actor, mentions.repoIds),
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
    // 只入队本次真正从孤儿变成该任务附件的 Markdown；跨任务引用不动、不重复入队。
    const newlyClaimed = claimed.filter((attachment) => attachment.taskId === null)
    const claimedSearchSources = newlyClaimed
      .filter((attachment) => isIndexableAttachment(attachment.filename))
      .map((attachment) => ({ kind: 'attachment' as const, sourceId: attachment.id }))
    if (claimedSearchSources.length > 0) await enqueueSearchRefreshes(tx, claimedSearchSources, at)
    const createdEventId = await recordTaskEvent(
      tx,
      { taskId: created.id, type: 'task_created', author, at },
      changes,
    )
    const watchingUserIds = new Set<number>(mentionedUserIds)
    if (createdByUserId !== null) watchingUserIds.add(createdByUserId)
    for (const userId of watchingUserIds) {
      await upsertTaskUserState(tx, userId, created.id, {
        watching: true,
        ...(mentionedUserIds.includes(userId) ? { lastMentionEventId: createdEventId } : {}),
      })
    }
    return (await lockTaskRows(tx, [created.id]))[0] ?? created
  })
  ctx.deps.coordinator.wakeTask(task.id)
  return taskUserSnapshot(ctx.deps.db.orm, ctx.humanPrincipal?.userId ?? null, task)
}

const taskMarkReadThrough: RpcHandler = async (ctx, raw) => {
  const input = parse(z.object({ taskId: IdSchema, eventId: z.number().int().positive() }), raw)
  const userId = ctx.humanPrincipal?.userId
  if (!userId) throw new RpcError('AuthenticationRequired', '需要用户账号登录')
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
    throw new RpcError('InvalidParams', 'eventId 不属于该任务')
  const [row] = await ctx.deps.db.orm
    .insert(taskUserStates)
    .values({ userId, taskId: input.taskId, lastReadEventId: input.eventId, updatedAt: Date.now() })
    .onConflictDoUpdate({
      target: [taskUserStates.userId, taskUserStates.taskId],
      set: {
        lastReadEventId: sql`GREATEST(${taskUserStates.lastReadEventId}, ${input.eventId})`,
        updatedAt: Date.now(),
      },
    })
    .returning({ lastReadEventId: taskUserStates.lastReadEventId })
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
          .select({ title: tasks.title })
          .from(tasks)
          .where(eq(tasks.id, task.parentTaskId))
          .limit(1)
  const snapshot = await taskUserSnapshot(ctx.deps.db.orm, ctx.humanPrincipal?.userId ?? null, task)
  const actor = await resolveRepoReadActor(ctx)
  const canEditCredentials =
    task.status === 'open' && ctx.humanPrincipal !== null && actor !== null
      ? await canReadTeam(ctx.deps.db.orm, actor, Number(task.teamId))
      : false
  const names = await userDisplayNames(ctx.deps, [task.ownerUserId, task.createdByUserId])
  return {
    ...snapshot,
    canEditCredentials,
    parentTitle: parent?.title ?? null,
    ownerDisplayName:
      task.ownerUserId === null ? null : (names.get(Number(task.ownerUserId)) ?? null),
    creatorDisplayName:
      task.createdByUserId === null ? null : (names.get(Number(task.createdByUserId)) ?? null),
  }
}

type TaskCredentialSource = 'auto' | 'team' | 'personal' | 'task'

/**
 * 任务凭证卡：返回 tasks.credentialIds 中的凭证（包括已删除的 id，用于「已删除」可移除），
 * 归属/可用判定复用 judgeCredentialAccess。available=false 时 availableReason 给出原因。
 */
const taskGetCredentials: RpcHandler = async (ctx, raw) => {
  const input = parse(z.object({ id: z.number().int().positive() }), raw)
  const db = ctx.deps.db.orm
  const actor = await requireResourceActor(ctx)
  const task = await assertTaskAccess(db, actor, input.id)
  const ids = [...new Set(numberArray(task.credentialIds))]
  if (ids.length === 0) return { items: [] }
  const rows = await db.select().from(credentials).where(inArray(credentials.id, ids))
  if (rows.length === 0) return { items: [] }
  const rowsById = new Map(rows.map((row) => [Number(row.id), row]))
  const teamIds = [
    ...new Set(
      rows
        .map((row) => (row.teamId === null ? null : Number(row.teamId)))
        .filter((id): id is number => id !== null),
    ),
  ]
  const personalOwnerIds = [
    ...new Set(
      rows
        .filter(
          (row) =>
            row.teamId === null &&
            row.taskId === null &&
            row.ownerUserId !== null &&
            row.ownerUserId !== undefined,
        )
        .map((row) => Number(row.ownerUserId)),
    ),
  ]
  const [teamRows, activeOwnerRows] = await Promise.all([
    teamIds.length
      ? db
          .select({ id: teams.id, name: teams.name, deletedAt: teams.deletedAt })
          .from(teams)
          .where(inArray(teams.id, teamIds))
      : Promise.resolve([] as Array<{ id: unknown; name: unknown; deletedAt: unknown }>),
    personalOwnerIds.length
      ? db
          .select({ id: users.id })
          .from(users)
          .where(and(inArray(users.id, personalOwnerIds), eq(users.status, 'active')))
      : Promise.resolve([] as Array<{ id: unknown }>),
  ])
  const liveTeams = new Set(
    teamRows.filter((row) => row.deletedAt === null).map((row) => Number(row.id)),
  )
  const teamNameById = new Map(teamRows.map((row) => [Number(row.id), String(row.name)]))
  const activeOwners = new Set(activeOwnerRows.map((row) => Number(row.id)))
  const items: Array<{
    id: number
    name: string
    source: TaskCredentialSource
    teamName: string | null
    available: boolean
    availableReason: string | null
  }> = []
  for (const id of ids) {
    const row = rowsById.get(id)
    if (!row) continue
    const deleted = row.deletedAt !== null && row.deletedAt !== undefined
    const verdict = judgeCredentialAccess(row, {
      declared: true,
      taskId: input.id,
      taskOpen: task.status === 'open',
      teamDeleted:
        row.teamId !== null && row.teamId !== undefined && !liveTeams.has(Number(row.teamId)),
      ownerUserActive: activeOwners.has(Number(row.ownerUserId)),
      deleted,
    })
    const source: TaskCredentialSource =
      verdict.kind === 'task'
        ? 'task'
        : verdict.kind === 'personal'
          ? 'personal'
          : row.autoMaterialize
            ? 'auto'
            : 'team'
    items.push({
      id,
      name: String(row.name),
      source,
      teamName:
        row.teamId === null || row.teamId === undefined
          ? null
          : (teamNameById.get(Number(row.teamId)) ?? null),
      available: verdict.usable,
      availableReason: verdict.reason,
    })
  }
  return { items }
}

async function taskNameMaps(
  orm: Parameters<RpcHandler>[0]['deps']['db']['orm'],
  rows: ReadonlyArray<{ teamId: number; repoId: number | null }>,
): Promise<{ teamNameById: Map<number, string>; repoNameById: Map<number, string> }> {
  const teamIds = [...new Set(rows.map((row) => Number(row.teamId)))]
  const repoIds = [
    ...new Set(
      rows
        .map((row) => row.repoId)
        .filter((repoId): repoId is number => repoId !== null)
        .map((repoId) => Number(repoId)),
    ),
  ]
  const [teamRows, repoRows] = await Promise.all([
    teamIds.length === 0
      ? Promise.resolve([] as Array<{ id: number; name: string }>)
      : orm
          .select({ id: teams.id, name: teams.name })
          .from(teams)
          .where(inArray(teams.id, teamIds)),
    repoIds.length === 0
      ? Promise.resolve([] as Array<{ id: number; name: string }>)
      : orm
          .select({ id: repos.id, name: repos.name })
          .from(repos)
          .where(inArray(repos.id, repoIds)),
  ])
  return {
    teamNameById: new Map(teamRows.map((row) => [Number(row.id), String(row.name)])),
    repoNameById: new Map(repoRows.map((row) => [Number(row.id), String(row.name)])),
  }
}

function withTaskNames(
  row: typeof tasks.$inferSelect,
  names: { teamNameById: Map<number, string>; repoNameById: Map<number, string> },
) {
  return {
    ...row,
    teamName: names.teamNameById.get(Number(row.teamId)) ?? null,
    repoName: row.repoId === null ? null : (names.repoNameById.get(Number(row.repoId)) ?? null),
  }
}

const taskList: RpcHandler = async (ctx, raw) => {
  const input = parse(
    z.object({
      repoId: IdSchema.optional(),
      repoIds: z.array(IdSchema).max(1000).optional(),
      teamId: IdSchema.optional(),
      status: z.enum(['open', 'closed']).optional(),
      isRecurring: z.boolean().optional(),
      // 我的任务 = 我创建 ∪ 我负责 ∪ 我关注（Human 语义）。
      // webapp 的 open 列表改用客户端筛选；closed 是懒加载分页，仍用它保证 mine 语义。
      filter: z.literal('mine').optional(),
      limit: z.number().int().min(1).max(MAX_PAGE_SIZE).optional(),
      cursor: z.string().min(1).optional(),
    }),
    raw,
  )
  const actor = await requireRepoReadActor(ctx)
  const visible = [...(await visibleTeamIds(ctx.deps.db.orm, actor))]
  const conditions = [
    // 查询期白名单下推：不可见团队的任务静默过滤（items 与 total 一致）。
    visible.length === 0 ? sql`false` : inArray(tasks.teamId, visible),
    // 软删库的历史任务与现状一致：不可见、详情 404。
    notExists(
      ctx.deps.db.orm
        .select({ id: repos.id })
        .from(repos)
        .where(and(eq(repos.id, tasks.repoId), sql`${repos.deletedAt} IS NOT NULL`)),
    ),
  ]
  if (input.filter === 'mine') {
    conditions.push(
      or(
        eq(tasks.createdByUserId, actor.userId),
        eq(tasks.ownerUserId, actor.userId),
        exists(
          ctx.deps.db.orm
            .select({ id: taskUserStates.id })
            .from(taskUserStates)
            .where(
              and(
                eq(taskUserStates.taskId, tasks.id),
                eq(taskUserStates.userId, actor.userId),
                eq(taskUserStates.watching, true),
              ),
            ),
        ),
      )!,
    )
  }
  if (input.repoId !== undefined && input.repoIds !== undefined)
    throw new RpcError('InvalidParams', 'repoId 与 repoIds 不能同时使用')
  if (input.repoId !== undefined) conditions.push(eq(tasks.repoId, input.repoId))
  if (input.teamId !== undefined) conditions.push(eq(tasks.teamId, input.teamId))
  const repoIds = input.repoIds === undefined ? undefined : [...new Set(input.repoIds)].sort()
  if (repoIds !== undefined)
    conditions.push(repoIds.length === 0 ? sql`false` : inArray(tasks.repoId, repoIds))
  if (input.status !== undefined) conditions.push(eq(tasks.status, input.status))
  if (input.isRecurring !== undefined) conditions.push(eq(tasks.isRecurring, input.isRecurring))
  const paginated =
    input.limit !== undefined ||
    input.cursor !== undefined ||
    input.repoIds !== undefined ||
    input.teamId !== undefined
  if (!paginated) {
    const rows = await ctx.deps.db.orm
      .select()
      .from(tasks)
      .where(and(...conditions))
      .orderBy(desc(tasks.createdAt))
    if (rows.length === 0) return { items: [] }
    const deniedTaskIds = await ownerAccessDeniedTaskIds(ctx.deps.db.orm, rows)
    const names = await taskNameMaps(ctx.deps.db.orm, rows)
    const stateByTask = await loadTaskUserStates(
      ctx.deps.db.orm,
      ctx.humanPrincipal?.userId ?? null,
      rows.map((row) => Number(row.id)),
    )
    return {
      items: rows.map((row) => ({
        ...taskListRow(withTaskNames(row, names), deniedTaskIds.has(Number(row.id))),
        ...userStateFields(stateByTask.get(Number(row.id))),
      })),
    }
  }
  const limit = input.limit ?? DEFAULT_PAGE_SIZE
  const filter = JSON.stringify({
    repoId: input.repoId ?? null,
    repoIds: repoIds ?? null,
    teamId: input.teamId ?? null,
    status: input.status ?? null,
    isRecurring: input.isRecurring ?? null,
    filter: input.filter ?? null,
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
  const deniedTaskIds = await ownerAccessDeniedTaskIds(ctx.deps.db.orm, pageRows)
  const names = await taskNameMaps(ctx.deps.db.orm, pageRows)
  const stateByTask = await loadTaskUserStates(
    ctx.deps.db.orm,
    ctx.humanPrincipal?.userId ?? null,
    pageRows.map((row) => Number(row.id)),
  )
  return {
    items: pageRows.map((row) => ({
      ...taskListRow(withTaskNames(row, names), deniedTaskIds.has(Number(row.id))),
      ...userStateFields(stateByTask.get(Number(row.id))),
    })),
    nextCursor:
      hasMore && last
        ? encodePageCursor({ kind: 'task-list', filter, value: last.updatedAt, id: last.id })
        : null,
    hasMore,
    total: totalRow?.value ?? 0,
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
    throw new RpcError('InvalidParams', 'throughEventId 不能早于 afterEventId')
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
  const items = await enrichPullRequestLinks(ctx.deps.db.orm, pageRows.map(taskEventRow))
  const names = await userDisplayNames(
    ctx.deps,
    items.filter((item) => item.authorType === 'user').map((item) => Number(item.authorId)),
  )
  return {
    items: items.map((item) => ({
      ...item,
      // 只有 user 作者取名；agent/user id 独立序列、会撞号，非 user 恒 null
      authorDisplayName:
        item.authorType === 'user' && Number.isInteger(item.authorId)
          ? (names.get(Number(item.authorId)) ?? null)
          : null,
    })),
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
    await assertTaskAccess(tx, await requireResourceActor(ctx), input.id)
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

const taskPinned: RpcHandler = async (ctx, raw) => {
  const input = parse(z.object({ id: z.number().int().positive(), pinned: z.boolean() }), raw)
  const userId = ctx.humanPrincipal?.userId
  if (!userId) throw new RpcError('AuthenticationRequired', '需要用户账号登录')
  const task = await ctx.deps.committedChanges.transaction(ctx.deps.db.orm, async (tx) => {
    const current = await requiredTask(tx, input.id)
    const [existing] = await tx
      .select({ pinnedAt: taskUserStates.pinnedAt })
      .from(taskUserStates)
      .where(and(eq(taskUserStates.userId, userId), eq(taskUserStates.taskId, input.id)))
      .limit(1)
    const alreadyPinned = existing?.pinnedAt != null
    if (input.pinned !== alreadyPinned) {
      await upsertTaskUserState(tx, userId, input.id, {
        pinnedAt: input.pinned ? Date.now() : null,
      })
    }
    return current
  })
  return taskUserSnapshot(ctx.deps.db.orm, userId, task)
}

const taskWatching: RpcHandler = async (ctx, raw) => {
  const input = parse(z.object({ id: z.number().int().positive(), watching: z.boolean() }), raw)
  const userId = ctx.humanPrincipal?.userId
  if (!userId) throw new RpcError('AuthenticationRequired', '需要用户账号登录')
  const task = await ctx.deps.committedChanges.transaction(ctx.deps.db.orm, async (tx) => {
    const current = await requiredTask(tx, input.id)
    await upsertTaskUserState(tx, userId, input.id, { watching: input.watching })
    return current
  })
  return taskUserSnapshot(ctx.deps.db.orm, userId, task)
}

const taskSetOwner: RpcHandler = async (ctx, raw) => {
  const input = parse(
    z.object({ id: z.number().int().positive(), userId: z.number().int().positive().nullable() }),
    raw,
  )
  const ownerUserId = input.userId
  const auditActor = await requireAuditActor(ctx)
  const task = await ctx.deps.committedChanges.transaction(ctx.deps.db.orm, async (tx, changes) => {
    const current = await requiredTask(tx, input.id)
    if (ownerUserId === null && (current.agentIds.length > 0 || current.pausedAgentIds.length > 0))
      throw new RpcError('InvalidParams', '进行中任务不能移除负责人，只能转交')
    if (ownerUserId !== null) {
      const [user] = await tx
        .select({ id: users.id, status: users.status })
        .from(users)
        .where(eq(users.id, ownerUserId))
        .limit(1)
      if (!user) objectNotFound('user', ownerUserId)
      if (user.status !== 'active') throw new RpcError('InvalidParams', '负责人必须是 active 用户')
      if (!(await isTaskOwnerCandidate(tx, Number(current.teamId), ownerUserId)))
        throw new RpcError('InvalidParams', '负责人必须是可见该代码库的 active 用户')
    }
    const previousOwnerUserId = current.ownerUserId == null ? null : Number(current.ownerUserId)
    // 换负责人会改变特权的权限来源：关闭特权，需新负责人重新开启，
    // 避免「成员先把自己设为负责人开特权、再把负责人转交超管」的提权链。
    const ownerChanged = previousOwnerUserId !== ownerUserId
    const [updated] = await tx
      .update(tasks)
      .set(ownerChanged ? { ownerUserId, privilegedMode: false } : { ownerUserId })
      .where(eq(tasks.id, input.id))
      .returning()
    if (!updated) objectNotFound('task', input.id)
    if (ownerUserId !== null)
      await upsertTaskUserState(tx, ownerUserId, input.id, { watching: true })
    if (previousOwnerUserId !== ownerUserId)
      await recordAudit(tx, {
        action: 'task/setOwner',
        targetType: 'task',
        targetId: current.id,
        targetName: current.title,
        actor: auditActor,
        before: { ownerUserId: previousOwnerUserId },
        after: { ownerUserId },
        sourceIp: ctx.sourceIp ?? null,
        requestId: ctx.requestId,
      })
    recordTaskChange(changes, 'updated', updated)
    return updated
  })
  const actor = await resolveRepoReadActor(ctx)
  return taskUserSnapshot(ctx.deps.db.orm, actor?.userId ?? null, task)
}

const taskAuthorizeCredential: RpcHandler = async (ctx, raw) => {
  if (!ctx.humanPrincipal) throw new RpcError('PermissionDenied', '只有人可以授权任务凭证')
  const input = parse(z.object({ taskId: IdSchema, credentialId: IdSchema }), raw)
  const orm = ctx.deps.db.orm
  const actor = await requireResourceActor(ctx)
  const auditActor = await requireAuditActor(ctx)
  await orm.transaction(async (tx) => {
    const task = await assertTaskAccess(tx, actor, input.taskId)
    if (task.status !== 'open') throw new RpcError('InvalidParams', '任务已关闭，不能授权凭证')
    const [credential] = await tx
      .select({ id: credentials.id, taskId: credentials.taskId })
      .from(credentials)
      .where(eq(credentials.id, input.credentialId))
      .limit(1)
    if (!credential) objectNotFound('credential', input.credentialId)
    if (credential.taskId !== null)
      throw new RpcError('InvalidParams', '任务临时凭证创建即授权，不能再次授权')
    await resolveAuthorizableCredentialIds(tx, {
      taskId: input.taskId,
      ids: [input.credentialId],
      actor,
    })
    const [locked] = await tx.select().from(tasks).where(eq(tasks.id, input.taskId)).for('update')
    if (!locked) objectNotFound('task', input.taskId)
    if (locked.credentialIds.includes(input.credentialId)) return
    const next = mergeCredentialIds(locked.credentialIds, [input.credentialId])
    await tx
      .update(tasks)
      .set({ credentialIds: next, updatedAt: stamp() })
      .where(eq(tasks.id, input.taskId))
    await recordAudit(tx, {
      action: 'task/authorizeCredential',
      targetType: 'credential',
      targetId: input.credentialId,
      targetName: null,
      actor: auditActor,
      before: { credentialIds: locked.credentialIds },
      after: { credentialIds: next },
      sourceIp: ctx.sourceIp ?? null,
      requestId: ctx.requestId,
    })
  })
  return { taskId: input.taskId, credentialId: input.credentialId, authorized: true }
}

const taskRevokeCredential: RpcHandler = async (ctx, raw) => {
  if (!ctx.humanPrincipal) throw new RpcError('PermissionDenied', '只有人可以撤回任务凭证')
  const input = parse(z.object({ taskId: IdSchema, credentialId: IdSchema }), raw)
  const orm = ctx.deps.db.orm
  const actor = await requireResourceActor(ctx)
  const auditActor = await requireAuditActor(ctx)
  await orm.transaction(async (tx) => {
    const task = await assertTaskAccess(tx, actor, input.taskId)
    if (task.status !== 'open') throw new RpcError('InvalidParams', '任务已关闭，不能撤回凭证')
    const [credential] = await tx
      .select({ id: credentials.id, taskId: credentials.taskId })
      .from(credentials)
      .where(eq(credentials.id, input.credentialId))
      .limit(1)
    if (credential && credential.taskId !== null)
      throw new RpcError('InvalidParams', '任务临时凭证请使用 credential/delete 删除')
    const [locked] = await tx.select().from(tasks).where(eq(tasks.id, input.taskId)).for('update')
    if (!locked) objectNotFound('task', input.taskId)
    if (!locked.credentialIds.includes(input.credentialId)) return
    const next = locked.credentialIds.filter((id) => Number(id) !== input.credentialId)
    await tx
      .update(tasks)
      .set({ credentialIds: next, updatedAt: stamp() })
      .where(eq(tasks.id, input.taskId))
    await recordAudit(tx, {
      action: 'task/revokeCredential',
      targetType: 'credential',
      targetId: input.credentialId,
      targetName: null,
      actor: auditActor,
      before: { credentialIds: locked.credentialIds },
      after: { credentialIds: next },
      sourceIp: ctx.sourceIp ?? null,
      requestId: ctx.requestId,
    })
  })
  const computers = [
    ...new Set(
      (
        await orm
          .select({ computerId: sessions.computerId })
          .from(sessions)
          .where(eq(sessions.taskId, input.taskId))
      ).map((row) => Number(row.computerId)),
    ),
  ]
  for (const computerId of computers) {
    void ctx.deps.daemonClient
      .credentialCleanup(computerId, input.taskId, input.credentialId, ctx.requestId)
      .catch((error) => {
        console.error('[task/revokeCredential] daemon cleanup failed', {
          computerId,
          taskId: input.taskId,
          credentialId: input.credentialId,
          error: String(error),
        })
      })
  }
  return { taskId: input.taskId, credentialId: input.credentialId, revoked: true }
}

export function registerTaskRoutes(register: Register) {
  register('task/create', taskCreate)
  register('task/get', taskGet)
  register('task/getCredentials', taskGetCredentials)
  register('task/authorizeCredential', taskAuthorizeCredential)
  register('task/revokeCredential', taskRevokeCredential)
  register('task/markReadThrough', taskMarkReadThrough)
  register('task/list', taskList)
  register('task/getEvents', taskEvents)
  register('task/setParent', taskSetParent)
  register('task/setPinned', taskPinned)
  register('task/setWatching', taskWatching)
  register('task/setOwner', taskSetOwner)
}
