import { z } from 'zod'
import { IdSchema, parse, type Register, sql } from './business-shared.js'
import { requireRepoReadActor } from './repo-visibility.js'
import { resolveRequestAuthor } from './request-author-context.js'
import type { RpcHandler } from './rpc.js'
import {
  deleteMemoryEntry,
  getMemoryEntry,
  listMemoryEntries,
  type MemoryKind,
  type MemoryStatus,
  recordMemoryEntry,
  reviewMemoryEntry,
} from './services/memory-entries.js'

const statusSchema = z.enum(['draft', 'unverified', 'verified', 'forgotten', 'active'])
const kindSchema = z.enum(['quote', 'reinforce', 'forgot', 'all'])

/** 入站参数：exposition 为当前字段；rationale 为旧 daemon CLI 的兼容别名，弃用窗口后移除。 */
export const memoryRecordInputSchema = z
  .object({
    eventId: IdSchema,
    content: z.string(),
    sourceText: z.string(),
    background: z.string(),
    exposition: z.string().optional(),
    rationale: z.string().optional(),
    scope: z.enum(['user', 'repo']).optional(),
    reinforceId: IdSchema.optional(),
    forgetId: IdSchema.optional(),
  })
  .strict()
  .refine((value) => value.exposition !== undefined || value.rationale !== undefined, {
    message: 'exposition is required',
    path: ['exposition'],
  })
  .transform((value) => ({ ...value, exposition: (value.exposition ?? value.rationale) as string }))

const memoryRecord: RpcHandler = async (ctx, raw) => {
  const p = parse(memoryRecordInputSchema, raw)
  const author = await resolveRequestAuthor(ctx)
  const actor = await requireRepoReadActor(ctx)
  return recordMemoryEntry(sql(ctx), {
    author,
    actor,
    eventId: p.eventId,
    content: p.content,
    sourceText: p.sourceText,
    background: p.background,
    exposition: p.exposition,
    ...(p.scope === undefined ? {} : { scope: p.scope }),
    ...(p.reinforceId === undefined ? {} : { reinforceId: p.reinforceId }),
    ...(p.forgetId === undefined ? {} : { forgetId: p.forgetId }),
  })
}

const memoryReview: RpcHandler = async (ctx, raw) => {
  const p = parse(z.object({ id: IdSchema, action: z.enum(['accept', 'reject']) }).strict(), raw)
  const author = await resolveRequestAuthor(ctx)
  const actor = await requireRepoReadActor(ctx)
  return reviewMemoryEntry(sql(ctx), { author, actor, id: p.id, action: p.action })
}

const memoryList: RpcHandler = async (ctx, raw) => {
  const p = parse(
    z
      .object({
        userId: IdSchema.optional(),
        repoId: IdSchema.optional(),
        kind: kindSchema.optional(),
        status: z.union([z.array(statusSchema).min(1), z.literal('all')]).optional(),
        parentId: IdSchema.optional(),
        includeDeleted: z.boolean().optional(),
      })
      .strict(),
    raw,
  )
  const author = await resolveRequestAuthor(ctx)
  await requireRepoReadActor(ctx)
  const items = await listMemoryEntries(sql(ctx), {
    author,
    ...(p.userId === undefined ? {} : { userId: p.userId }),
    ...(p.repoId === undefined ? {} : { repoId: p.repoId }),
    ...(p.kind === undefined ? {} : { kind: p.kind as MemoryKind | 'all' }),
    ...(p.status === undefined ? {} : { status: p.status as MemoryStatus[] | 'all' }),
    ...(p.parentId === undefined ? {} : { parentId: p.parentId }),
    ...(p.includeDeleted === undefined ? {} : { includeDeleted: p.includeDeleted }),
  })
  return { items }
}

const memoryGet: RpcHandler = async (ctx, raw) => {
  const p = parse(z.object({ id: IdSchema }).strict(), raw)
  await requireRepoReadActor(ctx)
  return getMemoryEntry(sql(ctx), { id: p.id })
}

const memoryDelete: RpcHandler = async (ctx, raw) => {
  const p = parse(z.object({ id: IdSchema }).strict(), raw)
  const author = await resolveRequestAuthor(ctx)
  const actor = await requireRepoReadActor(ctx)
  return deleteMemoryEntry(sql(ctx), { author, actor, id: p.id })
}

export function registerMemoryRoutes(register: Register) {
  register('memory/record', memoryRecord)
  register('memory/review', memoryReview)
  register('memory/list', memoryList)
  register('memory/get', memoryGet)
  register('memory/delete', memoryDelete)
}
