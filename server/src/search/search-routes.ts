import { randomBytes } from 'node:crypto'
import { and, eq, inArray, isNull, ne } from 'drizzle-orm'
import { z } from 'zod'
import { recordAuditStandalone, resolveAuditActor } from '../audit.js'
import { IdSchema, parse, type Register } from '../business-shared.js'
import { repos, tasks } from '../db/schema.js'
import { repoPermissionDenied, requireRepoReadActor, visibleRepoIds } from '../repo-visibility.js'
import { resolveRequestAuthor } from '../request-author-context.js'
import { RpcError, type RpcHandler } from '../rpc.js'
import { selectSearchMatch } from './search-highlight.js'

const taskSearch: RpcHandler = async (ctx, raw) => {
  const input = parse(
    z
      .object({
        query: z.string().trim().min(1).max(100),
        repoIds: z.array(IdSchema).min(1).optional(),
        offset: z.number().int().min(0).optional(),
        createdAtFrom: z.number().int().safe().min(0).optional(),
        createdAtTo: z.number().int().safe().min(0).optional(),
      })
      .strict()
      .refine(
        (value) => (value.createdAtFrom === undefined) === (value.createdAtTo === undefined),
        {
          message: 'Search time range requires both bounds',
        },
      )
      .refine(
        (value) =>
          value.createdAtFrom === undefined ||
          value.createdAtTo === undefined ||
          value.createdAtFrom <= value.createdAtTo,
        { message: 'Search time range is invalid' },
      ),
    raw,
  )
  const repoIds = input.repoIds ? [...new Set(input.repoIds)] : undefined
  const actor = await requireRepoReadActor(ctx)
  const visible = await visibleRepoIds(ctx.deps.db.orm, actor)
  // 客户端 scope：先校验存在性（不存在/systemTest/软删 ⇒ InvalidParams，保持现状），
  // 再与可见集合取交集；部分不可见静默剔出，全部不可见 ⇒ 403（不把无权伪装成没结果）。
  let scopedRepoIds: number[] | undefined
  if (repoIds) {
    const existing = await ctx.deps.db.orm
      .select({ id: repos.id })
      .from(repos)
      .where(
        and(inArray(repos.id, repoIds), ne(repos.repoType, 'systemTest'), isNull(repos.deletedAt)),
      )
    if (existing.length !== repoIds.length)
      throw new RpcError('InvalidParams', 'Search Repo scope is invalid')
    scopedRepoIds = repoIds.filter((id) => visible.has(id))
    if (scopedRepoIds.length === 0) repoPermissionDenied()
  }
  // 可见集为空 ⇒ 直接返回空页，不调 Meilisearch（也不发 repoId IN []）。
  const effectiveRepoIds = scopedRepoIds ?? [...visible]
  if (effectiveRepoIds.length === 0) return { items: [], nextOffset: null }
  const nonce = randomBytes(16).toString('hex')
  const highlightStart = `__BEECODEAI_${nonce}_START__`
  const highlightEnd = `__BEECODEAI_${nonce}_END__`
  const result = await ctx.deps.search
    .search({
      query: input.query,
      repoIds: effectiveRepoIds,
      ...(input.createdAtFrom === undefined
        ? {}
        : { createdAtFrom: input.createdAtFrom, createdAtTo: input.createdAtTo as number }),
      offset: input.offset ?? 0,
      highlightStart,
      highlightEnd,
    })
    .catch(() => {
      throw new RpcError('SearchUnavailable', 'Search service is temporarily unavailable')
    })
  const taskIds = [...new Set(result.hits.map((hit) => hit.taskId))]
  const rows =
    taskIds.length === 0
      ? []
      : await ctx.deps.db.orm
          .select({
            id: tasks.id,
            title: tasks.title,
            repoId: tasks.repoId,
            repoName: repos.name,
            status: tasks.status,
            updatedAt: tasks.updatedAt,
          })
          .from(tasks)
          .innerJoin(repos, eq(repos.id, tasks.repoId))
          .where(
            and(
              inArray(tasks.id, taskIds),
              ne(repos.repoType, 'systemTest'),
              isNull(repos.deletedAt),
              inArray(tasks.repoId, effectiveRepoIds),
            ),
          )
  const taskById = new Map(rows.map((row) => [row.id, row]))
  const items = result.hits.flatMap((hit) => {
    const task = taskById.get(hit.taskId)
    if (!task) return []
    return [
      {
        task,
        match: selectSearchMatch(
          { kind: hit.kind, ...hit._formatted },
          highlightStart,
          highlightEnd,
        ),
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
  parse(z.object({}).strict(), raw)
  const author = await resolveRequestAuthor(ctx)
  if (author.type !== 'human')
    throw new RpcError('PermissionDenied', 'Only Human may manage search')
  return ctx.deps.search.status()
}

const searchRebuild: RpcHandler = async (ctx, raw) => {
  parse(z.object({}).strict(), raw)
  const author = await resolveRequestAuthor(ctx)
  if (author.type !== 'human')
    throw new RpcError('PermissionDenied', 'Only Human may manage search')
  const rebuild = await ctx.deps.search.requestRebuild().catch((error: unknown) => {
    if (error instanceof RpcError) throw error
    // 普通 Error 失败钩子不记；统一成 RpcError 才产生 outcome=failure（SearchUnavailable → 503）
    throw new RpcError('SearchUnavailable', 'Search service is temporarily unavailable')
  })
  const actor = await resolveAuditActor(ctx)
  if (!actor) throw new RpcError('InternalError', 'Audit actor could not be resolved')
  await recordAuditStandalone(ctx.deps.db.orm, {
    action: 'search/rebuild',
    targetType: 'searchRebuild',
    targetId: rebuild.id,
    actor,
    sourceIp: ctx.sourceIp ?? null,
    requestId: ctx.requestId,
    after: { indexName: rebuild.indexName, status: rebuild.status },
  })
  return rebuild
}

export function registerSearchRoutes(register: Register): void {
  register('task/search', taskSearch)
  register('search/status', searchStatus)
  register('search/rebuild', searchRebuild)
}
