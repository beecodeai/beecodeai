import { z } from 'zod'
import { IdSchema, parse, type Register, sql } from './business-shared.js'
import { requireRepoReadActor } from './repo-visibility.js'
import { resolveRequestAuthor } from './request-author-context.js'
import type { RpcHandler } from './rpc.js'
import { deleteMemoryEntry, restoreMemoryEntry } from './services/memory-entry-manage.js'
import type { MemoryKind, MemoryStatus } from './services/memory-entry-model.js'
import { getMemoryEntry, listMemoryEntries } from './services/memory-entry-read.js'
import { recordMemoryEntry } from './services/memory-entry-record.js'
import { reviewMemoryEntry } from './services/memory-entry-review.js'

const statusSchema = z.enum(['draft', 'unverified', 'verified', 'forgotten', 'active'])
const kindSchema = z.enum(['quote', 'reinforce', 'forgot', 'all'])

const memoryRecord: RpcHandler = async (ctx, raw) => {
  const p = parse(
    z.object({
      eventId: IdSchema,
      content: z.string(),
      sourceText: z.string(),
      background: z.string(),
      exposition: z.string(),
      scope: z.enum(['user', 'team']).optional(),
      reinforceId: IdSchema.optional(),
      forgetId: IdSchema.optional(),
    }),
    raw,
  )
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
  const p = parse(z.object({ id: IdSchema, action: z.enum(['accept', 'reject']) }), raw)
  const author = await resolveRequestAuthor(ctx)
  const actor = await requireRepoReadActor(ctx)
  return reviewMemoryEntry(sql(ctx), { author, actor, id: p.id, action: p.action })
}

const memoryList: RpcHandler = async (ctx, raw) => {
  const p = parse(
    z.object({
      userId: IdSchema.optional(),
      teamId: IdSchema.optional(),
      kind: kindSchema.optional(),
      status: z.union([z.array(statusSchema).min(1), z.literal('all')]).optional(),
      parentId: IdSchema.optional(),
      includeDeleted: z.boolean().optional(),
    }),
    raw,
  )
  const author = await resolveRequestAuthor(ctx)
  const actor = await requireRepoReadActor(ctx)
  const items = await listMemoryEntries(sql(ctx), {
    author,
    actor,
    ...(p.userId === undefined ? {} : { userId: p.userId }),
    ...(p.teamId === undefined ? {} : { teamId: p.teamId }),
    ...(p.kind === undefined ? {} : { kind: p.kind as MemoryKind | 'all' }),
    ...(p.status === undefined ? {} : { status: p.status as MemoryStatus[] | 'all' }),
    ...(p.parentId === undefined ? {} : { parentId: p.parentId }),
    ...(p.includeDeleted === undefined ? {} : { includeDeleted: p.includeDeleted }),
  })
  return { items }
}

const memoryGet: RpcHandler = async (ctx, raw) => {
  const p = parse(z.object({ id: IdSchema }), raw)
  const actor = await requireRepoReadActor(ctx)
  return getMemoryEntry(sql(ctx), { id: p.id, actor })
}

const memoryDelete: RpcHandler = async (ctx, raw) => {
  const p = parse(z.object({ id: IdSchema }), raw)
  const author = await resolveRequestAuthor(ctx)
  const actor = await requireRepoReadActor(ctx)
  return deleteMemoryEntry(sql(ctx), { author, actor, id: p.id })
}

const memoryRestore: RpcHandler = async (ctx, raw) => {
  const p = parse(z.object({ id: IdSchema }), raw)
  const author = await resolveRequestAuthor(ctx)
  const actor = await requireRepoReadActor(ctx)
  return restoreMemoryEntry(sql(ctx), { author, actor, id: p.id })
}

export function registerMemoryRoutes(register: Register) {
  register('memory/record', memoryRecord)
  register('memory/review', memoryReview)
  register('memory/list', memoryList)
  register('memory/get', memoryGet)
  register('memory/delete', memoryDelete)
  register('memory/restore', memoryRestore)
}
