import { readFile } from 'node:fs/promises'
import { eq } from 'drizzle-orm'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import {
  applyRepoMembershipPlan,
  type BackfillPlan,
  loadRepoMembershipState,
  type MembershipMap,
  type MembershipRole,
  planRepoMembership,
  runBackfillRepoMembership,
} from '../../scripts/backfill-repo-membership.js'
import { openDatabase, type ServerDatabase } from '../../src/db/database.js'
import { agents, computers, repoMembers, repos, users } from '../../src/db/schema.js'
import { createTestDatabase, type TestDatabase } from '../fixtures/postgres.js'

let target: TestDatabase
let database: ServerDatabase
let userId = 0
let agentId = 0
let deletedAgentId = 0
let liveRepoId = 0
let deletedRepoId = 0
let unmappedRepoId = 0

async function readAgentIds(repoId: number): Promise<number[]> {
  const [row] = await database.orm
    .select({ agentIds: repos.agentIds })
    .from(repos)
    .where(eq(repos.id, repoId))
  return row?.agentIds ?? []
}

async function memberUserIds(repoId: number): Promise<number[]> {
  const rows = await database.orm
    .select({ userId: repoMembers.userId })
    .from(repoMembers)
    .where(eq(repoMembers.repoId, repoId))
  return rows.map((row) => row.userId).sort((a, b) => a - b)
}

beforeAll(async () => {
  target = await createTestDatabase('beecodeai_t43405_backfill')
  database = await openDatabase(target.appUrl)
  const [user] = await database.orm
    .insert(users)
    .values({
      email: 'boss@example.test',
      displayName: 'Boss',
      status: 'active',
      passwordHash: 'hash',
      createdAt: 1,
      updatedAt: 1,
    })
    .returning({ id: users.id })
  userId = user?.id ?? 0
  const [computer] = await database.orm
    .insert(computers)
    .values({ ownerUserId: userId, name: 'C', createdAt: 1, updatedAt: 1 })
    .returning({ id: computers.id })
  const insertAgent = async (name: string, deleted: boolean) => {
    const [row] = await database.orm
      .insert(agents)
      .values({
        computerId: computer?.id ?? 0,
        name,
        description: '',
        runtimeType: 'claude',
        builtinModel: '',
        ...(deleted ? { deletedAt: 1 } : {}),
        createdAt: 1,
        updatedAt: 1,
      })
      .returning({ id: agents.id })
    return row?.id ?? 0
  }
  agentId = await insertAgent('Live', false)
  deletedAgentId = await insertAgent('Deleted', true)
  const insertRepo = async (name: string, deleted: boolean) => {
    const [row] = await database.orm
      .insert(repos)
      .values({
        ownerUserId: null,
        name,
        repoType: 'git',
        ...(deleted ? { deletedAt: 1 } : {}),
        createdAt: 1,
        updatedAt: 1,
      })
      .returning({ id: repos.id })
    return row?.id ?? 0
  }
  liveRepoId = await insertRepo('Live Repo', false)
  deletedRepoId = await insertRepo('Deleted Repo', true)
  unmappedRepoId = await insertRepo('Unmapped Repo', false)
})

afterAll(async () => {
  await database.close()
  await target.drop()
})

function buildMap(): MembershipMap {
  return {
    humanUserId: userId,
    humanRole: 'maintainer',
    entries: [
      {
        repoId: liveRepoId,
        users: [{ userId, role: 'maintainer' }],
        agentIds: [agentId, deletedAgentId],
      },
      { repoId: deletedRepoId, users: [{ userId, role: 'maintainer' }], agentIds: [agentId] },
    ],
  }
}

describe('backfill-repo-membership', () => {
  it('shipped map artifact parses and covers 46 production repos', async () => {
    const map = JSON.parse(
      await readFile(
        new URL('../../scripts/backfill-repo-membership-map.json', import.meta.url),
        'utf8',
      ),
    ) as MembershipMap
    expect(map.entries).toHaveLength(46)
    expect(map.entries.filter((entry) => entry.deleted)).toHaveLength(8)
    expect(map.entries.every((entry) => entry.users && entry.users.length > 0)).toBe(true)
  })

  it('plan：未映射 Repo 不动、软删 Repo 跳过、已有成员不重复、Agent 去重升序', () => {
    const state = new Map([
      [
        liveRepoId,
        {
          repoId: liveRepoId,
          repoName: 'Live Repo',
          deletedAt: null,
          memberUserIds: [userId],
          agentIds: [agentId],
        },
      ],
      [
        deletedRepoId,
        {
          repoId: deletedRepoId,
          repoName: 'Deleted Repo',
          deletedAt: 1,
          memberUserIds: [],
          agentIds: [],
        },
      ],
    ])
    const plan = planRepoMembership(buildMap(), state)
    const live = plan.repos.find((repo) => repo.repoId === liveRepoId)
    expect(live?.addMembers).toEqual([])
    expect(live?.agentIds).toEqual([agentId, deletedAgentId].sort((a, b) => a - b))
    const deleted = plan.repos.find((repo) => repo.repoId === deletedRepoId)
    expect(deleted?.skipped).toBe('repo-deleted')
    expect(plan.repos.find((repo) => repo.repoId === unmappedRepoId)).toBeUndefined()
  })

  it('dry-run 不写库；--apply 单事务幂等写入，删除态 Agent 作为坏引用保留', async () => {
    const messages: string[] = []
    const dry = await runBackfillRepoMembership({
      orm: database.orm,
      map: buildMap(),
      apply: false,
      write: (value) => messages.push(value),
    })
    expect(dry.memberAdds).toBeGreaterThan(0)
    expect(messages.join('\n')).toContain('DRY-RUN')
    expect(await memberUserIds(liveRepoId)).toEqual([])
    expect(await readAgentIds(liveRepoId)).toEqual([])

    await runBackfillRepoMembership({
      orm: database.orm,
      map: buildMap(),
      apply: true,
      at: 123,
      write: () => {},
    })
    expect(await memberUserIds(liveRepoId)).toEqual([userId])
    expect(await readAgentIds(liveRepoId)).toEqual([agentId, deletedAgentId].sort((a, b) => a - b))
    expect(await readAgentIds(deletedRepoId)).toEqual([])
    expect(await readAgentIds(unmappedRepoId)).toEqual([])

    // 第二次 apply 幂等：无新增。
    const second = await runBackfillRepoMembership({
      orm: database.orm,
      map: buildMap(),
      apply: true,
      at: 456,
      write: () => {},
    })
    expect(second.memberAdds).toBe(0)
    expect(await memberUserIds(liveRepoId)).toEqual([userId])
  })

  it('--apply 单事务：任一步失败整体回滚', async () => {
    const [first] = await database.orm
      .insert(repos)
      .values({
        ownerUserId: null,
        name: 'Rollback A',
        repoType: 'git',
        createdAt: 1,
        updatedAt: 1,
      })
      .returning({ id: repos.id })
    const [second] = await database.orm
      .insert(repos)
      .values({
        ownerUserId: null,
        name: 'Rollback B',
        repoType: 'git',
        createdAt: 1,
        updatedAt: 1,
      })
      .returning({ id: repos.id })
    const firstRepoId = first?.id ?? 0
    const secondRepoId = second?.id ?? 0
    const plan: BackfillPlan = {
      repos: [
        {
          repoId: firstRepoId,
          repoName: 'Rollback A',
          skipped: null,
          addMembers: [{ userId, role: 'maintainer' }],
          agentIds: null,
        },
        {
          repoId: secondRepoId,
          repoName: 'Rollback B',
          skipped: null,
          addMembers: [{ userId, role: 'invalid' as unknown as MembershipRole }],
          agentIds: null,
        },
      ],
      memberAdds: 2,
      agentAdds: 0,
    }
    await expect(applyRepoMembershipPlan(database.orm, plan, 789)).rejects.toBeTruthy()
    expect(await memberUserIds(firstRepoId)).toEqual([])
    expect(await memberUserIds(secondRepoId)).toEqual([])
  })

  it('loadRepoMembershipState 读回现有成员与 agentIds', async () => {
    const state = await loadRepoMembershipState(database.orm, [liveRepoId])
    const live = state.get(liveRepoId)
    expect(live?.memberUserIds).toEqual([userId])
    expect(live?.agentIds).toEqual([agentId, deletedAgentId].sort((a, b) => a - b))
  })
})
