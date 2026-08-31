import { randomBytes } from 'node:crypto'
import { and, eq, inArray, isNull, ne } from 'drizzle-orm'
import { z } from 'zod'
import { IdSchema, parse, type Register } from '../business-shared.js'
import { repos, tasks } from '../db/schema.js'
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
  if (repoIds) {
    const visible = await ctx.deps.db.orm
      .select({ id: repos.id })
      .from(repos)
      .where(
        and(inArray(repos.id, repoIds), ne(repos.repoType, 'systemTest'), isNull(repos.deletedAt)),
      )
    if (visible.length !== repoIds.length)
      throw new RpcError('InvalidParams', 'Search Repo scope is invalid')
  }
  const nonce = randomBytes(16).toString('hex')
  const highlightStart = `__BEECODEAI_${nonce}_START__`
  const highlightEnd = `__BEECODEAI_${nonce}_END__`
  const result = await ctx.deps.search
    .search({
      query: input.query,
      ...(repoIds ? { repoIds } : {}),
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
              ...(repoIds ? [inArray(tasks.repoId, repoIds)] : []),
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
  return ctx.deps.search.requestRebuild()
}

export function registerSearchRoutes(register: Register): void {
  register('task/search', taskSearch)
  register('search/status', searchStatus)
  register('search/rebuild', searchRebuild)
}
