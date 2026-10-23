import {
  and,
  asc,
  count,
  desc,
  eq,
  exists,
  inArray,
  isNotNull,
  lt,
  notExists,
  or,
  type SQL,
  sql,
} from 'drizzle-orm'
import { z } from 'zod'
import { IdSchema, parse, type Register, stamp } from './business-shared.js'
import { recordSessionChange } from './committed-changes.js'
import { computers, repos, sessions, tasks } from './db/schema.js'
import {
  DEFAULT_PAGE_SIZE,
  decodePageCursor,
  encodePageCursor,
  MAX_PAGE_SIZE,
} from './page-cursor.js'
import { visibleTeamIds } from './repo-visibility.js'
import { requireResourceActor } from './resource-access.js'
import { RpcError, type RpcHandler } from './rpc.js'
import type { EndReason } from './session-planner.js'

/** session/* 响应的显式投影：只暴露客户端契约字段，不随 DB 加列漂移。 */
function sessionResponse(row: typeof sessions.$inferSelect) {
  return {
    id: Number(row.id),
    taskId: Number(row.taskId),
    agentId: Number(row.agentId),
    computerId: Number(row.computerId),
    desiredState: row.desiredState,
    desiredReason: row.desiredReason,
    lastStatus: row.lastStatus,
    lastStatusAt: row.lastStatusAt,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    desiredEndedAt: row.desiredEndedAt,
  }
}

const list: RpcHandler = async (ctx, raw) => {
  const p = parse(
    z.object({
      taskId: z.number().int().positive().optional(),
      agentId: IdSchema.optional(),
      computerId: IdSchema.optional(),
      desiredState: z.enum(['active', 'ended']).optional(),
      lastStatus: z.string().optional(),
      taskIds: z.array(IdSchema).max(50).optional(),
      latestPerTaskAgent: z.literal(true).optional(),
      limit: z.number().int().min(1).max(MAX_PAGE_SIZE).optional(),
      cursor: z.string().min(1).optional(),
    }),
    raw,
  )
  if (p.taskId !== undefined && p.taskIds !== undefined)
    throw new RpcError('InvalidParams', 'taskId 与 taskIds 不能同时使用')
  if (p.latestPerTaskAgent && p.taskIds === undefined)
    throw new RpcError('InvalidParams', 'latestPerTaskAgent 需要提供 taskIds')
  const filters: SQL[] = []
  // 软删库的会话对任何 actor 不可见（覆盖超管与设备 owner 分支）；
  // 用 not exists(软删库) 而非 exists(存活库)，避免误伤 task 行缺失的历史数据。
  filters.push(
    notExists(
      ctx.deps.db.orm
        .select({ id: tasks.id })
        .from(tasks)
        .innerJoin(repos, eq(repos.id, tasks.repoId))
        .where(and(eq(tasks.id, sessions.taskId), isNotNull(repos.deletedAt))),
    ),
  )
  if (p.taskId !== undefined) filters.push(eq(sessions.taskId, p.taskId))
  if (p.agentId !== undefined) filters.push(eq(sessions.agentId, p.agentId))
  if (p.computerId !== undefined) filters.push(eq(sessions.computerId, p.computerId))
  if (p.desiredState !== undefined) filters.push(eq(sessions.desiredState, p.desiredState))
  if (p.lastStatus !== undefined) filters.push(eq(sessions.lastStatus, p.lastStatus))
  const taskIds = p.taskIds === undefined ? undefined : [...new Set(p.taskIds)].sort()
  if (taskIds !== undefined)
    filters.push(taskIds.length === 0 ? sql`false` : inArray(sessions.taskId, taskIds))
  // 会话可见性：任务库成员 ∪ 自己电脑上的会话（仅 Human）∪ 超管（Boss 210935）。
  const actor = await requireResourceActor(ctx)
  const isHuman = ctx.humanPrincipal !== undefined
  if (!actor.isSuperAdmin) {
    const visible = [...(await visibleTeamIds(ctx.deps.db.orm, actor))]
    const access: SQL[] = []
    if (visible.length > 0)
      access.push(
        exists(
          ctx.deps.db.orm
            .select({ id: tasks.id })
            .from(tasks)
            .where(
              and(
                eq(tasks.id, sessions.taskId),
                inArray(tasks.teamId, visible),
                notExists(
                  ctx.deps.db.orm
                    .select({ id: repos.id })
                    .from(repos)
                    .where(and(eq(repos.id, tasks.repoId), isNotNull(repos.deletedAt))),
                ),
              ),
            ),
        ),
      )
    // 设备 owner 豁免仅 Human，与 assertSessionAccess(opts.human) 同一谓词。
    if (isHuman) {
      const ownedComputers = await ctx.deps.db.orm
        .select({ id: computers.id })
        .from(computers)
        .where(eq(computers.ownerUserId, actor.userId))
      if (ownedComputers.length > 0)
        access.push(
          inArray(
            sessions.computerId,
            ownedComputers.map((row) => Number(row.id)),
          ),
        )
    }
    filters.push(access.length > 0 ? or(...access)! : sql`false`)
  }
  const paginated =
    p.limit !== undefined ||
    p.cursor !== undefined ||
    p.taskIds !== undefined ||
    p.latestPerTaskAgent
  if (!paginated)
    return {
      items: (
        await ctx.deps.db.orm
          .select()
          .from(sessions)
          .where(filters.length ? and(...filters) : undefined)
          .orderBy(asc(sessions.createdAt), asc(sessions.id))
      ).map(sessionResponse),
    }
  const limit = p.limit ?? DEFAULT_PAGE_SIZE
  const filter = JSON.stringify({
    taskId: p.taskId ?? null,
    taskIds: taskIds ?? null,
    agentId: p.agentId ?? null,
    computerId: p.computerId ?? null,
    desiredState: p.desiredState ?? null,
    lastStatus: p.lastStatus ?? null,
    latestPerTaskAgent: p.latestPerTaskAgent ?? false,
  })
  const cursor = decodePageCursor(p.cursor, { kind: 'session-list', filter })
  const base = p.latestPerTaskAgent
    ? ctx.deps.db.orm
        .selectDistinctOn([sessions.taskId, sessions.agentId])
        .from(sessions)
        .where(filters.length ? and(...filters) : undefined)
        .orderBy(sessions.taskId, sessions.agentId, desc(sessions.createdAt), desc(sessions.id))
        .as('latest_sessions')
    : ctx.deps.db.orm
        .select()
        .from(sessions)
        .where(filters.length ? and(...filters) : undefined)
        .as('listed_sessions')
  const pageFilters: SQL[] = []
  if (cursor)
    pageFilters.push(
      or(
        lt(base.createdAt, cursor.value),
        and(eq(base.createdAt, cursor.value), lt(base.id, cursor.id)),
      )!,
    )
  const rows = await ctx.deps.db.orm
    .select()
    .from(base)
    .where(pageFilters.length ? and(...pageFilters) : undefined)
    .orderBy(desc(base.createdAt), desc(base.id))
    .limit(limit + 1)
  const hasMore = rows.length > limit
  const pageRows = rows.slice(0, limit)
  const last = pageRows.at(-1)
  const [totalRow] = await ctx.deps.db.orm.select({ value: count() }).from(base)
  return {
    items: pageRows.map(sessionResponse),
    nextCursor:
      hasMore && last
        ? encodePageCursor({ kind: 'session-list', filter, value: last.createdAt, id: last.id })
        : null,
    hasMore,
    total: totalRow?.value ?? 0,
  }
}

const get: RpcHandler = async (ctx, raw) => {
  const p = parse(z.object({ sessionId: IdSchema }), raw)
  const [row] = await ctx.deps.db.orm.select().from(sessions).where(eq(sessions.id, p.sessionId))
  if (!row) throw new RpcError('SessionNotFound', '对话不存在', { sessionId: p.sessionId })
  return sessionResponse(row)
}

const end =
  (reason: EndReason): RpcHandler =>
  async (ctx, raw) => {
    const p = parse(z.object({ sessionId: IdSchema }), raw)
    await ctx.deps.committedChanges.transaction(ctx.deps.db.orm, async (tx, changes) => {
      const [row] = await tx
        .select()
        .from(sessions)
        .where(eq(sessions.id, p.sessionId))
        .for('update')
      if (!row) throw new RpcError('SessionNotFound', '对话不存在', { sessionId: p.sessionId })
      const shouldUpdate =
        row.desiredState === 'active' ||
        (reason === 'abandon' &&
          row.desiredReason !== 'abandon' &&
          row.desiredReason !== 'computer_deleted')
      if (!shouldUpdate) return
      const at = stamp()
      const [updated] = await tx
        .update(sessions)
        .set({ desiredState: 'ended', desiredReason: reason, desiredEndedAt: at, updatedAt: at })
        .where(eq(sessions.id, p.sessionId))
        .returning()
      if (!updated) throw new Error('SessionUpdateFailed')
      recordSessionChange(changes, 'updated', updated)
    })
    void ctx.deps.coordinator.endSession(p.sessionId, reason as 'close' | 'abandon', ctx.requestId)
    return { accepted: true, sessionId: p.sessionId }
  }

export function registerSessionRoutes(register: Register) {
  register('session/list', list)
  register('session/get', get)
  register('session/close', end('close'))
  register('session/abandon', end('abandon'))
}
