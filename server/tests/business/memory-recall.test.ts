import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { attachmentDate, attachmentFilePath } from '../../src/attachment-ref.js'
import {
  attachments,
  memoryEntries,
  repoMembers,
  repos,
  taskEvents,
  tasks,
  users,
} from '../../src/db/schema.js'
import {
  deleteMemoryEntry,
  getMemoryEntry,
  listMemoryEntries,
  MEMORY_SCOPE_CAPACITY_TOKENS,
  recordMemoryEntry,
  restoreMemoryEntry,
  reviewMemoryEntry,
} from '../../src/services/memory-entries.js'
import {
  recordMemoryRecallFromAttachments,
  recordMemoryRecallIds,
  resetAttachmentRecallCache,
} from '../../src/services/memory-recall.js'
import { type OpenTestDatabase, openTestDatabase } from '../fixtures/postgres.js'

let target: OpenTestDatabase
const ACTOR_OWNER = { userId: 1, isSuperAdmin: false }
const COMMENT_1 = '不要过度设计，从用户角度、业务场景和需求考虑，做最小有效的设计。'
const COMMENT_2 = '校验不要放在多个地方，收拢到服务端一处。'
const QUOTE_CONTENT = '不要过度设计：从用户角度、业务场景和需求考虑，做最小有效'
function agent(id: number, taskId: number) {
  return { type: 'agent' as const, id, taskId }
}
function orm() {
  return target.database.orm
}

async function seed() {
  const db = orm()
  await db.insert(users).values({
    id: 1,
    email: 'owner@test',
    displayName: 'Owner',
    status: 'active',
    passwordHash: 'x',
    isSuperAdmin: false,
    createdAt: 1,
    updatedAt: 1,
  })
  await db.insert(repos).values({
    id: 29,
    ownerUserId: 1,
    name: 'repo',
    repoType: 'empty',
    agentIds: [],
    createdAt: 1,
    updatedAt: 1,
  })
  await db.insert(repoMembers).values({
    id: 1,
    repoId: 29,
    userId: 1,
    role: 'member',
    createdAt: 1,
    updatedAt: 1,
  })
  const taskRows = []
  const eventRows = []
  for (let index = 0; index < 4; index += 1) {
    const taskId = 100 + index
    taskRows.push({
      id: taskId,
      repoId: 29,
      title: `task ${taskId}`,
      status: 'open',
      agentIds: [10 + index * 2, 11 + index * 2],
      executorAgentId: 10 + index * 2,
      reviewerAgentId: 11 + index * 2,
      ownerUserId: 1,
      createdAt: 1,
      updatedAt: 1,
    })
    eventRows.push({
      id: 1001 + index * 100,
      taskId,
      type: 'comment',
      authorType: 'user',
      authorId: 1,
      content: COMMENT_1,
      createdAt: 1,
    })
    eventRows.push({
      id: 1002 + index * 100,
      taskId,
      type: 'comment',
      authorType: 'user',
      authorId: 1,
      content: COMMENT_2,
      createdAt: 1,
    })
  }
  await db.insert(tasks).values(taskRows)
  await db.insert(taskEvents).values(eventRows)
  await target.syncIdentities()
}

async function createQuote(taskIndex: number) {
  return recordMemoryEntry(orm(), {
    author: agent(10 + taskIndex * 2, 100 + taskIndex),
    actor: ACTOR_OWNER,
    eventId: 1001 + taskIndex * 100,
    content: QUOTE_CONTENT,
    sourceText: COMMENT_1,
    background: '背景',
    exposition: '理由',
    scope: 'user',
  })
}

async function acceptQuote(taskIndex: number) {
  const quote = await createQuote(taskIndex)
  await reviewMemoryEntry(orm(), {
    author: agent(11 + taskIndex * 2, 100 + taskIndex),
    actor: ACTOR_OWNER,
    id: quote.id,
    action: 'accept',
  })
  return quote
}

async function createReinforce(quoteId: number, taskIndex: number) {
  return recordMemoryEntry(orm(), {
    author: agent(10 + taskIndex * 2, 100 + taskIndex),
    actor: ACTOR_OWNER,
    eventId: 1001 + taskIndex * 100,
    content: QUOTE_CONTENT,
    sourceText: COMMENT_1,
    background: '新情境',
    exposition: '再次确认',
    reinforceId: quoteId,
  })
}

/** 直接插一条已生效 quote，给定 tokenCount / createdAt / firstRecalledAt，用来把池顶到边界。 */
async function insertFilledQuote(input: {
  id: number
  tokenCount: number
  createdAt: number
  firstRecalledAt?: number
}) {
  await orm()
    .insert(memoryEntries)
    .values({
      id: input.id,
      kind: 'quote',
      parentId: null,
      status: 'unverified',
      scope: 'user',
      repoId: null,
      userId: 1,
      content: `填充条目 ${input.id}`,
      background: '',
      exposition: '',
      tokenCount: input.tokenCount,
      // 每个填充条用不同来源事件，避免撞 idx_memoryEntries_quote_event。
      sourceEventId: 100000 + input.id,
      sourceTaskId: 100,
      sourceText: COMMENT_2,
      sourceUserId: 1,
      createdAt: input.createdAt,
      updatedAt: input.createdAt,
      firstRecalledAt: input.firstRecalledAt ?? null,
      firstRecalledTaskId: input.firstRecalledAt === undefined ? null : 101,
      lastRecalledAt: input.firstRecalledAt ?? null,
      lastRecalledTaskId: input.firstRecalledAt === undefined ? null : 101,
    })
}

/** 直接插一条生效 quote（可指定 verified），作为强化的父条；tokenCount 可控。 */
async function insertQuote(input: {
  id: number
  tokenCount: number
  status: 'unverified' | 'verified'
  updatedAt?: number
}) {
  await orm()
    .insert(memoryEntries)
    .values({
      id: input.id,
      kind: 'quote',
      parentId: null,
      status: input.status,
      scope: 'user',
      repoId: null,
      userId: 1,
      content: `父条 ${input.id}`,
      background: '',
      exposition: '',
      tokenCount: input.tokenCount,
      sourceEventId: 300000 + input.id,
      sourceTaskId: 100,
      sourceText: COMMENT_1,
      sourceUserId: 1,
      createdAt: input.updatedAt ?? 1000,
      updatedAt: input.updatedAt ?? 1000,
    })
}

/** 直接插一条 active 强化；sourceTaskId 唯一，避免撞 reinforce_task 唯一索引。 */
async function insertActiveReinforce(input: {
  id: number
  parentId: number
  tokenCount: number
  updatedAt: number
}) {
  await orm()
    .insert(memoryEntries)
    .values({
      id: input.id,
      kind: 'reinforce',
      parentId: input.parentId,
      status: 'active',
      scope: 'user',
      repoId: null,
      userId: 1,
      content: `强化条目 ${input.id}`,
      background: '',
      exposition: '',
      tokenCount: input.tokenCount,
      sourceEventId: 200000 + input.id,
      sourceTaskId: 200 + input.id,
      sourceText: COMMENT_1,
      sourceUserId: 1,
      createdAt: input.updatedAt,
      updatedAt: input.updatedAt,
    })
}

async function lite(id: number) {
  return (await listMemoryEntries(orm(), { author: agent(11, 100), actor: ACTOR_OWNER })).find(
    (item) => item.id === id,
  )
}

beforeEach(async () => {
  resetAttachmentRecallCache()
  target = await openTestDatabase('memory_recall')
  await seed()
})
afterEach(async () => {
  await target.cleanup()
})

describe('memoryEntries recall marker', () => {
  it('外部任务引用写 first/last；来源任务自己引用不算；first 只写一次', async () => {
    const quote = await acceptQuote(0)
    expect(
      await recordMemoryRecallIds(orm(), { ids: [quote.id], citingTaskId: 100, now: 5000 }),
    ).toBe(0)
    expect((await lite(quote.id))?.firstRecalledAt).toBeNull()

    expect(
      await recordMemoryRecallIds(orm(), { ids: [quote.id], citingTaskId: 101, now: 5000 }),
    ).toBe(1)
    expect(await lite(quote.id)).toMatchObject({
      firstRecalledAt: 5000,
      firstRecalledTaskId: 101,
      lastRecalledAt: 5000,
      lastRecalledTaskId: 101,
    })

    expect(
      await recordMemoryRecallIds(orm(), { ids: [quote.id], citingTaskId: 102, now: 9000 }),
    ).toBe(1)
    expect(await lite(quote.id)).toMatchObject({
      firstRecalledAt: 5000,
      firstRecalledTaskId: 101,
      lastRecalledAt: 9000,
      lastRecalledTaskId: 102,
    })
  })

  it('引用 reinforce 记到父 quote；引用不存在的 id 不报错也不算数', async () => {
    const quote = await acceptQuote(0)
    const reinforce = await createReinforce(quote.id, 1)
    await reviewMemoryEntry(orm(), {
      author: agent(13, 101),
      actor: ACTOR_OWNER,
      id: reinforce.id,
      action: 'accept',
    })
    expect(
      await recordMemoryRecallIds(orm(), {
        ids: [reinforce.id, 999999],
        citingTaskId: 102,
        now: 7000,
      }),
    ).toBe(1)
    expect((await lite(quote.id))?.firstRecalledTaskId).toBe(102)
  })
})

describe('memoryEntries auto-evict on accept', () => {
  it('池满时淘汰本 scope 零召回最老的一条，写 forgot 留痕并返回被淘汰条目', async () => {
    await insertFilledQuote({ id: 900, tokenCount: MEMORY_SCOPE_CAPACITY_TOKENS, createdAt: 1000 })
    const fresh = await createQuote(1)
    const reviewed = await reviewMemoryEntry(orm(), {
      author: agent(13, 101),
      actor: ACTOR_OWNER,
      id: fresh.id,
      action: 'accept',
    })
    expect(reviewed.evicted).toEqual([{ id: 900, content: '填充条目 900' }])
    expect(
      (await getMemoryEntry(orm(), { actor: ACTOR_OWNER, id: 900 })).entry.deletedAt,
    ).not.toBeNull()
    expect((await getMemoryEntry(orm(), { actor: ACTOR_OWNER, id: fresh.id })).entry.status).toBe(
      'unverified',
    )

    // 被淘汰的父条是软删的，查它的 forgot 留痕要显式 includeDeleted。
    const children = await listMemoryEntries(orm(), {
      author: agent(13, 101),
      actor: ACTOR_OWNER,
      parentId: 900,
      includeDeleted: true,
    })
    expect(children).toHaveLength(1)
    const audit = await getMemoryEntry(orm(), { actor: ACTOR_OWNER, id: children[0]!.id })
    expect(audit.entry.kind).toBe('forgot')
    expect(audit.entry.content).toBe('')
    expect(audit.entry.background).toBe('')
    expect(audit.entry.exposition).toContain('容量淘汰')
    // 留痕的来源取触发本次 accept 的草稿（任务 101 的 fresh quote）。
    expect(audit.entry.sourceTaskId).toBe(101)
  })

  it('有 recall 或 active reinforce 的条目都不算零召回；没有候选即 MEMORY_SCOPE_FULL', async () => {
    const quote = await acceptQuote(0)
    const reinforce = await createReinforce(quote.id, 1)
    await reviewMemoryEntry(orm(), {
      author: agent(13, 101),
      actor: ACTOR_OWNER,
      id: reinforce.id,
      action: 'accept',
    })
    // 池里只有两条：一条有 active reinforce（quote），一条已 recalled；两条都不是零召回。
    await insertFilledQuote({
      id: 901,
      tokenCount: MEMORY_SCOPE_CAPACITY_TOKENS,
      createdAt: 2000,
      firstRecalledAt: 2500,
    })
    const fresh = await createQuote(2)
    await expect(
      reviewMemoryEntry(orm(), {
        author: agent(15, 102),
        actor: ACTOR_OWNER,
        id: fresh.id,
        action: 'accept',
      }),
    ).rejects.toMatchObject({ code: 'MEMORY_SCOPE_FULL' })
    expect(
      (await getMemoryEntry(orm(), { actor: ACTOR_OWNER, id: quote.id })).entry.deletedAt,
    ).toBeNull()
    expect(
      (await getMemoryEntry(orm(), { actor: ACTOR_OWNER, id: 901 })).entry.deletedAt,
    ).toBeNull()
  })

  it('并发 accept：各自淘汰不同条目，不会重复淘汰同一条', async () => {
    await insertFilledQuote({ id: 910, tokenCount: 8000, createdAt: 1000 })
    await insertFilledQuote({ id: 911, tokenCount: 8000, createdAt: 2000 })
    const a = await createQuote(0)
    const b = await createQuote(1)
    const results = await Promise.allSettled([
      reviewMemoryEntry(orm(), {
        author: agent(11, 100),
        actor: ACTOR_OWNER,
        id: a.id,
        action: 'accept',
      }),
      reviewMemoryEntry(orm(), {
        author: agent(13, 101),
        actor: ACTOR_OWNER,
        id: b.id,
        action: 'accept',
      }),
    ])
    const fulfilled = results.filter((item) => item.status === 'fulfilled')
    expect(fulfilled).toHaveLength(2)
    const evictedIds = fulfilled.flatMap((item) =>
      item.status === 'fulfilled' ? item.value.evicted.map((entry) => entry.id) : [],
    )
    // 不重复淘汰同一条：重复淘汰会撞 idx_memoryEntries_forgot_once。
    expect(new Set(evictedIds).size).toBe(evictedIds.length)
    // 每条淘汰都有且只有一条 forgot 留痕，被淘汰条都已软删。
    const audits = await listMemoryEntries(orm(), {
      author: agent(11, 100),
      actor: ACTOR_OWNER,
      kind: 'forgot',
      status: 'all',
      includeDeleted: true,
    })
    expect(audits).toHaveLength(evictedIds.length)
    for (const id of evictedIds)
      expect(
        (await getMemoryEntry(orm(), { actor: ACTOR_OWNER, id })).entry.deletedAt,
      ).not.toBeNull()
  })

  it('accept reinforce 排除自己的父记忆，不会淘汰出孤儿强化', async () => {
    const quote = await acceptQuote(0)
    const reinforce = await createReinforce(quote.id, 1)
    // 填充条目 createdAt 远晚于父记忆：若无排除，父记忆（零召回且更老）会先被选中。
    await insertFilledQuote({
      id: 903,
      tokenCount: MEMORY_SCOPE_CAPACITY_TOKENS - 1,
      createdAt: 999999,
    })
    const reviewed = await reviewMemoryEntry(orm(), {
      author: agent(13, 101),
      actor: ACTOR_OWNER,
      id: reinforce.id,
      action: 'accept',
    })
    expect(reviewed.evicted).toEqual([{ id: 903, content: '填充条目 903' }])
    const parent = await getMemoryEntry(orm(), { actor: ACTOR_OWNER, id: quote.id })
    expect(parent.entry.deletedAt).toBeNull()
    expect(parent.entry.status).toBe('verified')
  })

  it('挂有待审 forget 草稿的 quote 不参与淘汰，避免撞 forgot 唯一索引', async () => {
    // pending 更老：若 forgot 目标不被排除，会先被选中，随后插入留痕撞 idx_memoryEntries_forgot_once。
    const pending = await acceptQuote(0)
    await recordMemoryEntry(orm(), {
      author: agent(10, 100),
      actor: ACTOR_OWNER,
      eventId: 1002,
      content: COMMENT_2,
      sourceText: COMMENT_2,
      background: 'b',
      exposition: 'r',
      forgetId: pending.id,
    })
    await insertFilledQuote({
      id: 920,
      tokenCount: MEMORY_SCOPE_CAPACITY_TOKENS,
      createdAt: Date.now() + 100000,
    })
    const fresh = await createQuote(1)
    const reviewed = await reviewMemoryEntry(orm(), {
      author: agent(13, 101),
      actor: ACTOR_OWNER,
      id: fresh.id,
      action: 'accept',
    })
    expect(reviewed.evicted).toEqual([{ id: 920, content: '填充条目 920' }])
    expect(
      (await getMemoryEntry(orm(), { actor: ACTOR_OWNER, id: pending.id })).entry.deletedAt,
    ).toBeNull()
  })

  it('池满时先清理冗余强化，不淘汰 quote，父条仍 verified', async () => {
    await insertQuote({ id: 930, tokenCount: 0, status: 'verified' })
    await insertActiveReinforce({ id: 931, parentId: 930, tokenCount: 40, updatedAt: 1000 })
    await insertActiveReinforce({ id: 932, parentId: 930, tokenCount: 40, updatedAt: 2000 })
    await insertFilledQuote({
      id: 900,
      tokenCount: MEMORY_SCOPE_CAPACITY_TOKENS - 80,
      createdAt: 1000,
    })
    const fresh = await createQuote(1)
    const reviewed = await reviewMemoryEntry(orm(), {
      author: agent(13, 101),
      actor: ACTOR_OWNER,
      id: fresh.id,
      action: 'accept',
    })
    expect(reviewed.evicted).toEqual([{ id: 931, content: '强化条目 931' }])
    const parent = await getMemoryEntry(orm(), { actor: ACTOR_OWNER, id: 930 })
    expect(parent.entry.deletedAt).toBeNull()
    expect(parent.entry.status).toBe('verified')
    expect(parent.entry.reinforceCount).toBe(1)
    const audits = await listMemoryEntries(orm(), {
      author: agent(13, 101),
      actor: ACTOR_OWNER,
      parentId: 931,
      kind: 'forgot',
      status: 'all',
      includeDeleted: true,
    })
    expect(audits).toHaveLength(1)
    expect(audits[0]!.content).toBe('')
    const audit = await getMemoryEntry(orm(), { actor: ACTOR_OWNER, id: audits[0]!.id })
    expect(audit.entry.exposition).toContain('冗余强化')
  })

  it('父条只有 1 条强化时不进入候选，回退到 quote 淘汰', async () => {
    await insertQuote({ id: 933, tokenCount: 0, status: 'verified' })
    await insertActiveReinforce({ id: 934, parentId: 933, tokenCount: 40, updatedAt: 1000 })
    await insertFilledQuote({
      id: 900,
      tokenCount: MEMORY_SCOPE_CAPACITY_TOKENS - 40,
      createdAt: 1000,
    })
    const fresh = await createQuote(1)
    const reviewed = await reviewMemoryEntry(orm(), {
      author: agent(13, 101),
      actor: ACTOR_OWNER,
      id: fresh.id,
      action: 'accept',
    })
    expect(reviewed.evicted).toEqual([{ id: 900, content: '填充条目 900' }])
    expect(
      (await getMemoryEntry(orm(), { actor: ACTOR_OWNER, id: 934 })).entry.deletedAt,
    ).toBeNull()
  })

  it('accept reinforce 排除自己的父条，优先清理其他父条的冗余强化', async () => {
    await insertQuote({ id: 940, tokenCount: 0, status: 'verified' })
    await insertActiveReinforce({ id: 941, parentId: 940, tokenCount: 40, updatedAt: 1000 })
    await insertActiveReinforce({ id: 942, parentId: 940, tokenCount: 40, updatedAt: 2000 })
    await insertQuote({ id: 950, tokenCount: 0, status: 'verified' })
    await insertActiveReinforce({ id: 951, parentId: 950, tokenCount: 40, updatedAt: 1000 })
    await insertActiveReinforce({ id: 952, parentId: 950, tokenCount: 40, updatedAt: 2000 })
    await insertFilledQuote({
      id: 900,
      tokenCount: MEMORY_SCOPE_CAPACITY_TOKENS - 160,
      createdAt: 1000,
    })
    const fresh = await createReinforce(940, 1)
    const reviewed = await reviewMemoryEntry(orm(), {
      author: agent(13, 101),
      actor: ACTOR_OWNER,
      id: fresh.id,
      action: 'accept',
    })
    expect(reviewed.evicted).toEqual([{ id: 951, content: '强化条目 951' }])
    expect(
      (await getMemoryEntry(orm(), { actor: ACTOR_OWNER, id: 940 })).entry.reinforceCount,
    ).toBe(3)
    expect(
      (await getMemoryEntry(orm(), { actor: ACTOR_OWNER, id: 950 })).entry.reinforceCount,
    ).toBe(1)
  })

  it('并发 accept 抢同一条冗余强化时不重复写留痕，父条至少留 1 条', async () => {
    await insertQuote({ id: 960, tokenCount: 0, status: 'verified' })
    await insertActiveReinforce({ id: 961, parentId: 960, tokenCount: 40, updatedAt: 1000 })
    await insertActiveReinforce({ id: 962, parentId: 960, tokenCount: 40, updatedAt: 2000 })
    await insertFilledQuote({
      id: 900,
      tokenCount: MEMORY_SCOPE_CAPACITY_TOKENS - 80,
      createdAt: 1000,
    })
    const a = await createQuote(0)
    const b = await createQuote(1)
    const results = await Promise.allSettled([
      reviewMemoryEntry(orm(), {
        author: agent(11, 100),
        actor: ACTOR_OWNER,
        id: a.id,
        action: 'accept',
      }),
      reviewMemoryEntry(orm(), {
        author: agent(13, 101),
        actor: ACTOR_OWNER,
        id: b.id,
        action: 'accept',
      }),
    ])
    const fulfilled = results.filter((item) => item.status === 'fulfilled')
    expect(fulfilled).toHaveLength(2)
    const evictedIds = fulfilled.flatMap((item) =>
      item.status === 'fulfilled' ? item.value.evicted.map((entry) => entry.id) : [],
    )
    expect(new Set(evictedIds).size).toBe(evictedIds.length)
    const parent = await getMemoryEntry(orm(), { actor: ACTOR_OWNER, id: 960 })
    expect(parent.entry.reinforceCount).toBeGreaterThanOrEqual(1)
  })

  it('普通 Agent 可恢复被淘汰的强化；deletedReason=evicted；恢复后撤回留痕', async () => {
    await insertQuote({ id: 970, tokenCount: 0, status: 'verified' })
    await insertActiveReinforce({ id: 971, parentId: 970, tokenCount: 40, updatedAt: 1000 })
    await insertActiveReinforce({ id: 972, parentId: 970, tokenCount: 40, updatedAt: 2000 })
    await insertFilledQuote({
      id: 900,
      tokenCount: MEMORY_SCOPE_CAPACITY_TOKENS - 80,
      createdAt: 1000,
    })
    const fresh = await createQuote(1)
    const reviewed = await reviewMemoryEntry(orm(), {
      author: agent(13, 101),
      actor: ACTOR_OWNER,
      id: fresh.id,
      action: 'accept',
    })
    expect(reviewed.evicted).toEqual([{ id: 971, content: '强化条目 971' }])
    const detail = await getMemoryEntry(orm(), { actor: ACTOR_OWNER, id: 971 })
    expect(detail.entry).toMatchObject({ selfDeleted: true, deletedReason: 'evicted' })
    const audits = await listMemoryEntries(orm(), {
      author: agent(13, 101),
      actor: ACTOR_OWNER,
      parentId: 971,
      kind: 'forgot',
      status: 'all',
      includeDeleted: true,
    })
    expect(audits).toHaveLength(1)
    expect(audits[0]!.content).toBe('')
    await restoreMemoryEntry(orm(), {
      author: agent(10, 100),
      actor: ACTOR_OWNER,
      id: 971,
    })
    const restored = await getMemoryEntry(orm(), { actor: ACTOR_OWNER, id: 971 })
    expect(restored.entry).toMatchObject({
      selfDeleted: false,
      deletedReason: null,
      status: 'active',
    })
    const auditsAfter = await listMemoryEntries(orm(), {
      author: agent(13, 101),
      actor: ACTOR_OWNER,
      parentId: 971,
      kind: 'forgot',
      status: 'all',
      includeDeleted: true,
    })
    expect(auditsAfter[0]!.deletedAt).not.toBeNull()
  })

  it('普通 Agent 不能恢复人工删除的强化；负责人可以', async () => {
    await insertQuote({ id: 980, tokenCount: 0, status: 'verified' })
    await insertActiveReinforce({ id: 981, parentId: 980, tokenCount: 40, updatedAt: 1000 })
    await deleteMemoryEntry(orm(), {
      author: { type: 'user', id: 1, taskId: null },
      actor: ACTOR_OWNER,
      id: 981,
    })
    await expect(
      restoreMemoryEntry(orm(), { author: agent(10, 100), actor: ACTOR_OWNER, id: 981 }),
    ).rejects.toMatchObject({ code: 'PermissionDenied' })
    await expect(
      restoreMemoryEntry(orm(), {
        author: { type: 'user', id: 1, taskId: null },
        actor: ACTOR_OWNER,
        id: 981,
      }),
    ).resolves.toMatchObject({ id: 981, kind: 'reinforce', status: 'active' })
  })
})

describe('memoryEntries attachment recall', () => {
  it('评论引用的 .md 附件正文里的 mention://memory 计入召回；非 .md 跳过、来源任务排除', async () => {
    const quote = await acceptQuote(0)
    const root = mkdtempSync(join(tmpdir(), 'memory-recall-'))
    try {
      const attachmentDir = join(root, 'attachments')
      const createdAt = Date.now()
      await orm()
        .insert(attachments)
        .values([
          {
            id: 1,
            taskId: 1,
            createdByUserId: 1,
            filename: 'note.md',
            extension: 'md',
            sizeBytes: 0,
            createdAt,
          },
          {
            id: 2,
            taskId: 1,
            createdByUserId: 1,
            filename: 'note.txt',
            extension: 'txt',
            sizeBytes: 0,
            createdAt,
          },
        ])
      mkdirSync(join(attachmentDir, attachmentDate(createdAt)), { recursive: true })
      const mention = `引用 [记忆](mention://memory/${quote.id})`
      writeFileSync(
        attachmentFilePath(attachmentDir, { id: 1, extension: 'md', createdAt }),
        mention,
      )
      writeFileSync(
        attachmentFilePath(attachmentDir, { id: 2, extension: 'txt', createdAt }),
        mention,
      )

      // 来源任务自己引用不算召回。
      expect(
        await recordMemoryRecallFromAttachments(orm(), {
          attachmentIds: [1],
          citingTaskId: 100,
          attachmentDir,
        }),
      ).toBe(0)
      expect((await lite(quote.id))?.firstRecalledAt).toBeNull()

      // 外部任务引用 .md 算；同批次的 .txt 忽略。
      expect(
        await recordMemoryRecallFromAttachments(orm(), {
          attachmentIds: [1, 2],
          citingTaskId: 101,
          attachmentDir,
        }),
      ).toBe(1)
      expect((await lite(quote.id))?.firstRecalledTaskId).toBe(101)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
})
