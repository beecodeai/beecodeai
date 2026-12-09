import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { memoryEntries, teams } from '../../src/db/schema.js'
import { teamMemoryCount } from '../../src/services/memory-entry-store.js'
import { type OpenTestDatabase, openTestDatabase } from '../fixtures/postgres.js'

let target: OpenTestDatabase
function orm() {
  return target.database.orm
}

async function insertMemory(input: {
  scope: 'user' | 'team'
  teamId: number | null
  userId: number | null
  status: string
  tokenCount: number
  deletedAt?: number | null
  sourceEventId: number
}) {
  await orm()
    .insert(memoryEntries)
    .values({
      kind: 'quote',
      parentId: null,
      status: input.status,
      scope: input.scope,
      teamId: input.teamId,
      userId: input.userId,
      content: 'memory ' + input.sourceEventId,
      background: '',
      exposition: '',
      tokenCount: input.tokenCount,
      sourceEventId: input.sourceEventId,
      sourceTaskId: 1,
      sourceText: 'source',
      sourceUserId: 1,
      createdAt: 1,
      updatedAt: 1,
      deletedAt: input.deletedAt ?? null,
      deletedByUserId: input.deletedAt === null || input.deletedAt === undefined ? null : 1,
    })
}

beforeEach(async () => {
  target = await openTestDatabase('team_memory_count')
  await orm()
    .insert(teams)
    .values({ id: 2, ownerUserId: 1, name: 'other-team', createdAt: 1, updatedAt: 1 })
})
afterEach(async () => {
  await target.cleanup()
})

describe('teamMemoryCount', () => {
  it('只计本团队未删除的生效 quote；用量与 16k 口径一致', async () => {
    await insertMemory({
      scope: 'team',
      teamId: target.defaultTeamId,
      userId: null,
      status: 'unverified',
      tokenCount: 10,
      sourceEventId: 1,
    })
    await insertMemory({
      scope: 'team',
      teamId: target.defaultTeamId,
      userId: null,
      status: 'verified',
      tokenCount: 20,
      sourceEventId: 2,
    })
    await insertMemory({
      scope: 'team',
      teamId: target.defaultTeamId,
      userId: null,
      status: 'draft',
      tokenCount: 30,
      sourceEventId: 3,
    })
    await insertMemory({
      scope: 'team',
      teamId: target.defaultTeamId,
      userId: null,
      status: 'verified',
      tokenCount: 40,
      deletedAt: 2,
      sourceEventId: 4,
    })
    await insertMemory({
      scope: 'user',
      teamId: null,
      userId: 1,
      status: 'verified',
      tokenCount: 50,
      sourceEventId: 5,
    })
    await insertMemory({
      scope: 'team',
      teamId: 2,
      userId: null,
      status: 'verified',
      tokenCount: 60,
      sourceEventId: 6,
    })

    await expect(teamMemoryCount(orm(), target.defaultTeamId)).resolves.toBe(2)
  })
})
