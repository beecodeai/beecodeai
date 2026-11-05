import { randomBytes } from 'node:crypto'
import { and, eq, inArray, isNull } from 'drizzle-orm'
import { z } from 'zod'
import { recordAuditStandalone, requireAuditActor } from '../audit.js'
import { IdSchema, parse, type Register } from '../business-shared.js'
import { repos, tasks, teams } from '../db/schema.js'
import {
  repoPermissionDenied,
  requireRepoReadActor,
  visibleRepoIds,
  visibleTeamIds,
} from '../repo-visibility.js'
import { resolveRequestAuthor } from '../request-author-context.js'
import { RpcError, type RpcHandler } from '../rpc.js'
import { parseSearchDocumentTarget } from './search-documents.js'
import { selectSearchMatch } from './search-highlight.js'
import { searchRebuildOperation } from './search-service.js'

const taskSearch: RpcHandler = async (ctx, raw) => {
  const input = parse(
    z
      .object({
        query: z.string().trim().min(1).max(100),
        teamIds: z.array(IdSchema).min(1).optional(),
        repoIds: z.array(IdSchema).min(1).optional(),
        offset: z.number().int().min(0).optional(),
        createdAtFrom: z.number().int().safe().min(0).optional(),
        createdAtTo: z.number().int().safe().min(0).optional(),
      })

      .refine(
        (value) => (value.createdAtFrom === undefined) === (value.createdAtTo === undefined),
        {
          message: '搜索时间范围必须同时指定起止时间',
        },
      )
      .refine(
        (value) =>
          value.createdAtFrom === undefined ||
          value.createdAtTo === undefined ||
          value.createdAtFrom <= value.createdAtTo,
        { message: '搜索时间范围无效' },
      ),
    raw,
  )
  const teamIds = input.teamIds ? [...new Set(input.teamIds)] : undefined
  const repoIds = input.repoIds ? [...new Set(input.repoIds)] : undefined
  const actor = await requireRepoReadActor(ctx)
  const visible = await visibleTeamIds(ctx.deps.db.orm, actor)
  const visibleRepos = await visibleRepoIds(ctx.deps.db.orm, actor)
  // 客户端 scope：先校验存在性（不存在/system/软删 ⇒ InvalidParams），再与可见集合取交集；
  // 部分不可见静默剔出，全部不可见 ⇒ 403（不把无权伪装成没结果）。
  let scopedTeamIds: number[] | undefined
  if (teamIds) {
    const existing = await ctx.deps.db.orm
      .select({ id: teams.id })
      .from(teams)
      .where(and(inArray(teams.id, teamIds), eq(teams.isSystem, false), isNull(teams.deletedAt)))
    if (existing.length !== teamIds.length)
      throw new RpcError('InvalidParams', '搜索的团队范围无效')
    scopedTeamIds = teamIds.filter((id) => visible.has(id))
    if (scopedTeamIds.length === 0) repoPermissionDenied()
  }
  let scopedRepoIds: number[] | undefined
  if (repoIds) {
    const existingRepos = await ctx.deps.db.orm
      .select({ id: repos.id })
      .from(repos)
      .innerJoin(teams, eq(teams.id, repos.teamId))
      .where(
        and(
          inArray(repos.id, repoIds),
          isNull(repos.deletedAt),
          eq(teams.isSystem, false),
          isNull(teams.deletedAt),
        ),
      )
    if (existingRepos.length !== repoIds.length)
      throw new RpcError('InvalidParams', '搜索的代码库范围无效')
    scopedRepoIds = repoIds.filter((id) => visibleRepos.has(id))
    if (scopedRepoIds.length === 0) repoPermissionDenied()
  }
  // 可见集为空 ⇒ 直接返回空页，不调 Meilisearch（也不发 teamId IN []）。
  const effectiveTeamIds = scopedTeamIds ?? [...visible]
  if (effectiveTeamIds.length === 0) return { items: [], nextOffset: null }
  const nonce = randomBytes(16).toString('hex')
  const highlightStart = `__BEECODEAI_${nonce}_START__`
  const highlightEnd = `__BEECODEAI_${nonce}_END__`
  const result = await ctx.deps.search
    .search({
      query: input.query,
      teamIds: effectiveTeamIds,
      ...(scopedRepoIds ? { repoIds: scopedRepoIds } : {}),
      ...(input.createdAtFrom === undefined
        ? {}
        : { createdAtFrom: input.createdAtFrom, createdAtTo: input.createdAtTo as number }),
      offset: input.offset ?? 0,
      highlightStart,
      highlightEnd,
    })
    .catch(() => {
      throw new RpcError('SearchUnavailable', '搜索服务暂时不可用')
    })
  const taskIds = [...new Set(result.hits.map((hit) => hit.taskId))]
  const rows =
    taskIds.length === 0
      ? []
      : await ctx.deps.db.orm
          .select({
            id: tasks.id,
            title: tasks.title,
            teamId: tasks.teamId,
            teamName: teams.name,
            repoId: tasks.repoId,
            repoName: repos.name,
            status: tasks.status,
            updatedAt: tasks.updatedAt,
          })
          .from(tasks)
          .innerJoin(teams, eq(teams.id, tasks.teamId))
          .leftJoin(repos, eq(repos.id, tasks.repoId))
          .where(
            and(
              inArray(tasks.id, taskIds),
              eq(teams.isSystem, false),
              isNull(teams.deletedAt),
              isNull(repos.deletedAt),
              inArray(tasks.teamId, effectiveTeamIds),
            ),
          )
  const taskById = new Map(rows.map((row) => [row.id, row]))
  const items = result.hits.flatMap((hit) => {
    const task = taskById.get(hit.taskId)
    if (!task) return []
    return [
      {
        task,
        match: selectSearchMatch(hit._formatted, highlightStart, highlightEnd),
        matchTarget: parseSearchDocumentTarget(hit.id),
      },
    ]
  })
  const offset = input.offset ?? 0
  return {
    items,
    nextOffset: offset + 10 < result.estimatedTotalHits ? offset + 10 : null,
  }
}

const searchStatus: RpcHandler = async (ctx, raw) => {
  parse(z.object({}), raw)
  const author = await resolveRequestAuthor(ctx)
  if (author.type !== 'user') throw new RpcError('PermissionDenied', '只有用户账号可以管理搜索')
  return ctx.deps.search.status()
}

const searchRebuild: RpcHandler = async (ctx, raw) => {
  parse(z.object({}), raw)
  const author = await resolveRequestAuthor(ctx)
  if (author.type !== 'user') throw new RpcError('PermissionDenied', '只有用户账号可以管理搜索')
  const rebuild = await ctx.deps.search.requestRebuild().catch((error: unknown) => {
    if (error instanceof RpcError) throw error
    // 普通 Error 失败钩子不记；统一成 RpcError 才产生 outcome=failure（SearchUnavailable → 503）
    throw new RpcError('SearchUnavailable', '搜索服务暂时不可用')
  })
  const actor = await requireAuditActor(ctx)
  await recordAuditStandalone(ctx.deps.db.orm, {
    action: 'search/rebuild',
    targetType: 'searchRebuild',
    targetId: rebuild.id,
    actor,
    sourceIp: ctx.sourceIp ?? null,
    requestId: ctx.requestId,
    after: { indexName: rebuild.indexName, status: rebuild.status },
  })
  return searchRebuildOperation(rebuild)
}

export function registerSearchRoutes(register: Register): void {
  register('task/search', taskSearch)
  register('search/status', searchStatus)
  register('search/rebuild', searchRebuild)
}
