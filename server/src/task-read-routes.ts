import { and, count, desc, eq, exists, gt, inArray, lt, lte, or, sql } from 'drizzle-orm'
import { z } from 'zod'
import { IdSchema, objectNotFound, parse, taskListRow } from './business-shared.js'
import { repos, taskEvents as taskEventsTable, tasks, taskUserStates, teams } from './db/schema.js'
import { userDisplayNames } from './human-projection.js'
import {
  DEFAULT_PAGE_SIZE,
  decodePageCursor,
  encodePageCursor,
  MAX_PAGE_SIZE,
} from './page-cursor.js'
import { isPrivilegedExecutorByTask } from './privileged-executor.js'
import { enrichPullRequestLinks } from './pull-request-links.js'
import {
  ownerAccessDeniedTaskIds,
  requireRepoReadActor,
  visibleTeamIds,
} from './repo-visibility.js'
import { assertTaskAccess, requireResourceActor } from './resource-access.js'
import { type HandlerCtx, RpcError, type RpcHandler } from './rpc.js'
import {
  type TaskUserStateRow,
  taskStatePrincipal,
  taskUserSnapshot,
  userStateFields,
} from './task-collaboration.js'
import { taskCreatedContentRow, taskEventRow } from './task-events.js'
import { openChildTasks } from './task-parent.js'
import type { ServerDb } from './task-route-shared.js'
import { taskRepoNotDeleted } from './task-visibility.js'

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
      lastReadEventAt: taskEventsTable.createdAt,
      pinnedAt: taskUserStates.pinnedAt,
      watching: taskUserStates.watching,
      lastMentionEventId: taskUserStates.lastMentionEventId,
    })
    .from(taskUserStates)
    .leftJoin(taskEventsTable, eq(taskEventsTable.id, taskUserStates.lastReadEventId))
    .where(and(eq(taskUserStates.userId, userId), inArray(taskUserStates.taskId, taskIds)))
  for (const row of rows) result.set(Number(row.taskId), row)
  return result
}
/** 任务详情读视图：task/get 与按系列定位共用，保证返回形状一致。 */
async function taskDetailView(ctx: HandlerCtx, task: typeof tasks.$inferSelect) {
  // 当前调用者是否是所在任务的特权执行者；daemon 侧据此决定是否放行特权动作（缺字段即拒绝）。
  const privilegedExecutor = ctx.agentPrincipal
    ? await isPrivilegedExecutorByTask(
        ctx.deps.db.orm,
        ctx.agentPrincipal.agentId,
        ctx.agentPrincipal.taskId,
      )
    : false
  const [parent] =
    task.parentTaskId === null
      ? []
      : await ctx.deps.db.orm
          .select({ title: tasks.title })
          .from(tasks)
          .where(and(eq(tasks.id, task.parentTaskId), taskRepoNotDeleted(ctx.deps.db.orm)))
          .limit(1)
  const [snapshot, childTasks] = await Promise.all([
    taskUserSnapshot(ctx.deps.db.orm, taskStatePrincipal(ctx), task),
    openChildTasks(ctx.deps.db.orm, Number(task.id)),
  ])
  const names = await userDisplayNames(ctx.deps, [task.ownerUserId, task.createdByUserId])
  return {
    ...snapshot,
    privilegedExecutor,
    parentTitle: parent?.title ?? null,
    childTasks,
    ownerDisplayName:
      task.ownerUserId === null ? null : (names.get(Number(task.ownerUserId)) ?? null),
    creatorDisplayName:
      task.createdByUserId === null ? null : (names.get(Number(task.createdByUserId)) ?? null),
  }
}

export const taskGet: RpcHandler = async (ctx, raw) => {
  const input = parse(z.object({ id: z.number().int().positive() }), raw)
  const [task] = await ctx.deps.db.orm.select().from(tasks).where(eq(tasks.id, input.id)).limit(1)
  if (!task) objectNotFound('task', input.id)
  return taskDetailView(ctx, task)
}

/**
 * 定位任务所属重复任务系列的最新实例（id 最大的实例）。
 * 系列里任意实例都可以作为入口：全体实例共享 recurringSeriesId，一次查询即可，
 * 不沿 relatedIds / 事件逐代追踪。
 */
export const taskLatestRecurringInstance: RpcHandler = async (ctx, raw) => {
  const input = parse(z.object({ id: z.number().int().positive() }), raw)
  const db = ctx.deps.db.orm
  const [anchor] = await db.select().from(tasks).where(eq(tasks.id, input.id)).limit(1)
  if (!anchor) objectNotFound('task', input.id)
  if (anchor.recurringSeriesId === null && !anchor.isRecurring && anchor.recurrenceRule === null)
    throw new RpcError('InvalidParams', '该任务不是重复任务实例')
  const seriesId = anchor.recurringSeriesId ?? Number(anchor.id)
  const [latest] = await db
    .select()
    .from(tasks)
    .where(or(eq(tasks.recurringSeriesId, seriesId), eq(tasks.id, seriesId)))
    .orderBy(desc(tasks.id))
    .limit(1)
  if (!latest) throw new Error('Recurring series has no instance')
  // 系列可能跨团队（历史实例换过库）：返回对象必须仍可读。
  await assertTaskAccess(db, await requireResourceActor(ctx), Number(latest.id))
  return taskDetailView(ctx, latest)
}
async function taskNameMaps(
  orm: Parameters<RpcHandler>[0]['deps']['db']['orm'],
  rows: ReadonlyArray<{ teamId: number; repoId: number }>,
): Promise<{ teamNameById: Map<number, string>; repoNameById: Map<number, string> }> {
  const teamIds = [...new Set(rows.map((row) => Number(row.teamId)))]
  const repoIds = [...new Set(rows.map((row) => Number(row.repoId)))]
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
    repoName: names.repoNameById.get(Number(row.repoId)) ?? null,
  }
}
export const taskList: RpcHandler = async (ctx, raw) => {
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
    taskRepoNotDeleted(ctx.deps.db.orm),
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
    const stateByTask = ctx.humanPrincipal
      ? await loadTaskUserStates(
          ctx.deps.db.orm,
          ctx.humanPrincipal.userId,
          rows.map((row) => Number(row.id)),
        )
      : undefined
    return {
      items: rows.map((row) => ({
        ...taskListRow(withTaskNames(row, names), deniedTaskIds.has(Number(row.id))),
        ...(stateByTask ? userStateFields(stateByTask.get(Number(row.id))) : {}),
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
  const stateByTask = ctx.humanPrincipal
    ? await loadTaskUserStates(
        ctx.deps.db.orm,
        ctx.humanPrincipal.userId,
        pageRows.map((row) => Number(row.id)),
      )
    : undefined
  return {
    items: pageRows.map((row) => ({
      ...taskListRow(withTaskNames(row, names), deniedTaskIds.has(Number(row.id))),
      ...(stateByTask ? userStateFields(stateByTask.get(Number(row.id))) : {}),
    })),
    nextCursor:
      hasMore && last
        ? encodePageCursor({ kind: 'task-list', filter, value: last.updatedAt, id: last.id })
        : null,
    hasMore,
    total: totalRow?.value ?? 0,
  }
}
export const taskEvents: RpcHandler = async (ctx, raw) => {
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
  // 任务创建事件的正文是任务行当前描述：只有当前页含 task_created 才多读一次任务行。
  const creationDescription = pageRows.some((row) => row.type === 'task_created')
    ? (
        await ctx.deps.db.orm
          .select({ description: tasks.description })
          .from(tasks)
          .where(eq(tasks.id, input.taskId))
          .limit(1)
      )[0]?.description
    : null
  const items = await enrichPullRequestLinks(
    ctx.deps.db.orm,
    pageRows.map((row) => taskEventRow(taskCreatedContentRow(row, creationDescription))),
  )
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
