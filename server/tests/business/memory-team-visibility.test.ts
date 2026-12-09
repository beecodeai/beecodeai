import { eq } from 'drizzle-orm'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { repos, taskEvents, tasks, teamMembers, teams, users } from '../../src/db/schema.js'
import { clearRepoVisibilityCache } from '../../src/repo-visibility.js'
import { getMemoryEntry, listMemoryEntries } from '../../src/services/memory-entry-read.js'
import { recordMemoryEntry } from '../../src/services/memory-entry-record.js'
import { reviewMemoryEntry } from '../../src/services/memory-entry-review.js'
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
  const teamId = target.defaultTeamId
  await db.insert(users).values(
    [1, 2, 3, 4].map((id) => ({
      id,
      account: `u${id}@test`,
      displayName: `U${id}`,
      status: 'active',
      passwordHash: 'x',
      isSuperAdmin: id === 3,
      createdAt: 1,
      updatedAt: 1,
    })),
  )
  await db.insert(teams).values({
    id: 2,
    ownerUserId: 4,
    name: 'team-two',
    createdAt: 1,
    updatedAt: 1,
  })
  await db.insert(repos).values([
    { id: 29, teamId, name: 'repo-a', repoType: 'git', createdAt: 1, updatedAt: 1 },
    { id: 31, teamId, name: 'repo-a2', repoType: 'git', createdAt: 1, updatedAt: 1 },
    { id: 30, teamId: 2, name: 'repo-b', repoType: 'git', createdAt: 1, updatedAt: 1 },
  ])
  await db.insert(teamMembers).values({ id: 1, teamId, userId: 2, createdAt: 1, updatedAt: 1 })
  await db.insert(tasks).values([
    {
      id: 100,
      repoId: 29,
      teamId,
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
      repoId: 31,
      teamId,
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
      teamId: 2,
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

async function teamQuote() {
  const quote = await recordMemoryEntry(orm(), {
    author: agent(10, 100),
    actor: OWNER,
    eventId: 1001,
    content: QUOTE_CONTENT,
    sourceText: COMMENT_1,
    background: 'b',
    exposition: 'r',
    scope: 'team',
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
  target = await openTestDatabase('memory_team_visibility')
  clearRepoVisibilityCache()
  await seed()
})
afterEach(async () => {
  await target.cleanup()
})

describe('memory team scope visibility', () => {
  it('team 记忆：owner/member 可读，陌生人 403；user 记忆公开', async () => {
    const quote = await teamQuote()
    expect((await getMemoryEntry(orm(), { id: quote.id, actor: OWNER })).entry.scope).toBe('team')
    expect((await getMemoryEntry(orm(), { id: quote.id, actor: MEMBER })).entry.scope).toBe('team')
    await expect(getMemoryEntry(orm(), { id: quote.id, actor: STRANGER })).rejects.toMatchObject({
      code: 'PermissionDenied',
    })
    await expect(
      listMemoryEntries(orm(), {
        author: agent(10, 100),
        actor: STRANGER,
        teamId: target.defaultTeamId,
      }),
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
    expect((await getMemoryEntry(orm(), { id: userQuote.id, actor: SUPER })).entry.scope).toBe(
      'user',
    )
    expect((await getMemoryEntry(orm(), { id: userQuote.id, actor: STRANGER })).entry.scope).toBe(
      'user',
    )
  })

  it('团队软删后 team 记忆不可读；子条继承 teamId 并被同样判定', async () => {
    const quote = await teamQuote()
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
      'team',
    )
    expect(child.code).toBe('PermissionDenied')

    await orm()
      .update(teams)
      .set({ deletedAt: Date.now(), updatedAt: Date.now() })
      .where(eq(teams.id, target.defaultTeamId))
    clearRepoVisibilityCache()
    await expect(getMemoryEntry(orm(), { id: quote.id, actor: OWNER })).rejects.toMatchObject({
      code: 'PermissionDenied',
    })
    await expect(
      listMemoryEntries(orm(), {
        author: agent(10, 100),
        actor: OWNER,
        teamId: target.defaultTeamId,
      }),
    ).rejects.toMatchObject({ code: 'PermissionDenied' })
  })

  it('跨团队 reinforce/forget 被拒；同团队跨库正常；user 目标不受团队边界限制', async () => {
    const quote = await teamQuote()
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

    const sameTeamOtherRepo = await recordMemoryEntry(orm(), {
      author: agent(12, 101),
      actor: OWNER,
      eventId: 1002,
      content: QUOTE_CONTENT,
      sourceText: COMMENT_1,
      background: 'b',
      exposition: 'r',
      reinforceId: quote.id,
    })
    expect(sameTeamOtherRepo.kind).toBe('reinforce')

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
    await reviewMemoryEntry(orm(), {
      author: agent(11, 100),
      actor: OWNER,
      id: userQuote.id,
      action: 'accept',
    })
    const crossTeamUserReinforce = await recordMemoryEntry(orm(), {
      author: agent(20, 200),
      actor: OWNER,
      eventId: 2001,
      content: QUOTE_CONTENT,
      sourceText: COMMENT_1,
      background: 'b',
      exposition: 'r',
      reinforceId: userQuote.id,
    })
    expect(crossTeamUserReinforce.kind).toBe('reinforce')
  })
})
