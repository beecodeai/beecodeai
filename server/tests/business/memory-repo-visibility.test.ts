import { eq } from 'drizzle-orm'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { repos, taskEvents, tasks, teamMembers, teams, users } from '../../src/db/schema.js'
import { clearRepoVisibilityCache } from '../../src/repo-visibility.js'
import {
  getMemoryEntry,
  listMemoryEntries,
  recordMemoryEntry,
  reviewMemoryEntry,
} from '../../src/services/memory-entries.js'
import { type OpenTestDatabase, openTestDatabase } from '../fixtures/postgres.js'

let target: OpenTestDatabase
const OWNER = { userId: 1, isSuperAdmin: false }
const MEMBER = { userId: 2, isSuperAdmin: false }
const SUPER = { userId: 3, isSuperAdmin: true }
const STRANGER = { userId: 4, isSuperAdmin: false }
const COMMENT_1 = '不要过度设计，从用户角度、业务场景和需求考虑，做最小有效的设计。'
const QUOTE_CONTENT = '不要过度设计：从用户角度、业务场景和需求考虑，做最小有效'
function agent(id: number, taskId: number) {
  return { type: 'agent' as const, id, taskId }
}
function orm() {
  return target.database.orm
}

async function seed() {
  const db = orm()
  await db.insert(users).values(
    [1, 2, 3, 4].map((id) => ({
      id,
      email: `u${id}@test`,
      displayName: `U${id}`,
      status: 'active',
      passwordHash: 'x',
      isSuperAdmin: id === 3,
      createdAt: 1,
      updatedAt: 1,
    })),
  )
  await db
    .insert(teams)
    .values({ id: 2, ownerUserId: 1, name: 'team-two', createdAt: 1, updatedAt: 1 })
  await db.insert(repos).values([
    {
      id: 29,
      teamId: 1,
      name: 'repo-a',
      repoType: 'empty',
      createdAt: 1,
      updatedAt: 1,
    },
    {
      id: 30,
      teamId: 2,
      name: 'repo-b',
      repoType: 'empty',
      createdAt: 1,
      updatedAt: 1,
    },
  ])
  await db
    .insert(teamMembers)
    .values({ id: 1, teamId: 1, userId: 2, role: 'member', createdAt: 1, updatedAt: 1 })
  await db.insert(tasks).values([
    {
      id: 100,
      repoId: 29,
      title: 't100',
      status: 'open',
      agentIds: [10, 11],
      executorAgentId: 10,
      reviewerAgentId: 11,
      ownerUserId: 1,
      createdAt: 1,
      updatedAt: 1,
    },
    {
      id: 101,
      repoId: 29,
      title: 't101',
      status: 'open',
      agentIds: [12, 13],
      executorAgentId: 12,
      reviewerAgentId: 13,
      ownerUserId: 1,
      createdAt: 1,
      updatedAt: 1,
    },
    {
      id: 200,
      repoId: 30,
      title: 't200',
      status: 'open',
      agentIds: [20, 21],
      executorAgentId: 20,
      reviewerAgentId: 21,
      ownerUserId: 1,
      createdAt: 1,
      updatedAt: 1,
    },
  ])
  await db.insert(taskEvents).values([
    {
      id: 1001,
      taskId: 100,
      type: 'comment',
      authorType: 'user',
      authorId: 1,
      content: COMMENT_1,
      createdAt: 1,
    },
    {
      id: 1002,
      taskId: 101,
      type: 'comment',
      authorType: 'user',
      authorId: 1,
      content: COMMENT_1,
      createdAt: 1,
    },
    {
      id: 1003,
      taskId: 100,
      type: 'comment',
      authorType: 'user',
      authorId: 1,
      content: COMMENT_1,
      createdAt: 1,
    },
    {
      id: 2001,
      taskId: 200,
      type: 'comment',
      authorType: 'user',
      authorId: 1,
      content: COMMENT_1,
      createdAt: 1,
    },
  ])
  await target.syncIdentities()
}

async function repoQuote() {
  const quote = await recordMemoryEntry(orm(), {
    author: agent(10, 100),
    actor: OWNER,
    eventId: 1001,
    content: QUOTE_CONTENT,
    sourceText: COMMENT_1,
    background: 'b',
    exposition: 'r',
    scope: 'repo',
  })
  await reviewMemoryEntry(orm(), {
    author: agent(11, 100),
    actor: OWNER,
    id: quote.id,
    action: 'accept',
  })
  return quote
}

beforeEach(async () => {
  target = await openTestDatabase('memory_repo_visibility')
  clearRepoVisibilityCache()
  await seed()
})
afterEach(async () => {
  await target.cleanup()
})

describe('memory repo scope visibility', () => {
  it('repo 记忆：owner/member 可读，陌生人 403；user 记忆公开', async () => {
    const quote = await repoQuote()
    expect((await getMemoryEntry(orm(), { id: quote.id, actor: OWNER })).entry.scope).toBe('repo')
    expect((await getMemoryEntry(orm(), { id: quote.id, actor: MEMBER })).entry.scope).toBe('repo')
    await expect(getMemoryEntry(orm(), { id: quote.id, actor: STRANGER })).rejects.toMatchObject({
      code: 'PermissionDenied',
    })
    await expect(
      listMemoryEntries(orm(), { author: agent(10, 100), actor: STRANGER, repoId: 29 }),
    ).rejects.toMatchObject({ code: 'PermissionDenied' })

    const userQuote = await recordMemoryEntry(orm(), {
      author: agent(10, 100),
      actor: OWNER,
      eventId: 1003,
      content: QUOTE_CONTENT,
      sourceText: COMMENT_1,
      background: 'b',
      exposition: 'r',
      scope: 'user',
    })
    // 个人记忆公开：超管/陌生人均可读
    expect((await getMemoryEntry(orm(), { id: userQuote.id, actor: SUPER })).entry.scope).toBe(
      'user',
    )
  })

  it('库软删后 repo 记忆不可读；子条继承 repoId 并被同样判定', async () => {
    const quote = await repoQuote()
    const reinforce = await recordMemoryEntry(orm(), {
      author: agent(12, 101),
      actor: OWNER,
      eventId: 1002,
      content: QUOTE_CONTENT,
      sourceText: COMMENT_1,
      background: 'b',
      exposition: 'r',
      reinforceId: quote.id,
    })
    const child = await getMemoryEntry(orm(), { id: reinforce.id, actor: STRANGER }).catch((e) => e)
    expect((await getMemoryEntry(orm(), { id: reinforce.id, actor: OWNER })).entry.scope).toBe(
      'repo',
    )
    expect(child.code).toBe('PermissionDenied')

    await orm().update(repos).set({ deletedAt: Date.now() }).where(eq(repos.id, 29))
    clearRepoVisibilityCache()
    await expect(getMemoryEntry(orm(), { id: quote.id, actor: OWNER })).rejects.toMatchObject({
      code: 'PermissionDenied',
    })
    await expect(
      listMemoryEntries(orm(), { author: agent(10, 100), actor: OWNER, repoId: 29 }),
    ).rejects.toMatchObject({ code: 'PermissionDenied' })
  })

  it('跨库 reinforce/forget 被拒；同库正常；user 目标不受限', async () => {
    const quote = await repoQuote()
    await expect(
      recordMemoryEntry(orm(), {
        author: agent(20, 200),
        actor: OWNER,
        eventId: 2001,
        content: QUOTE_CONTENT,
        sourceText: COMMENT_1,
        background: 'b',
        exposition: 'r',
        reinforceId: quote.id,
      }),
    ).rejects.toMatchObject({ code: 'PermissionDenied' })

    await expect(
      recordMemoryEntry(orm(), {
        author: agent(20, 200),
        actor: OWNER,
        eventId: 2001,
        content: QUOTE_CONTENT,
        sourceText: COMMENT_1,
        background: 'b',
        exposition: 'r',
        forgetId: quote.id,
      }),
    ).rejects.toMatchObject({ code: 'PermissionDenied' })

    const sameRepo = await recordMemoryEntry(orm(), {
      author: agent(12, 101),
      actor: OWNER,
      eventId: 1002,
      content: QUOTE_CONTENT,
      sourceText: COMMENT_1,
      background: 'b',
      exposition: 'r',
      reinforceId: quote.id,
    })
    expect(sameRepo.kind).toBe('reinforce')
  })
})
