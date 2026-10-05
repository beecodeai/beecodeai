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
  type RepoMembershipState,
  runBackfillRepoMembership,
} from '../../src/backfill-repo-membership.js'
import { openDatabase, type ServerDatabase } from '../../src/db/database.js'
import { agents, computers, repoMembers, repos, users } from '../../src/db/schema.js'
import {
  canGovernRepo,
  canReadRepo,
  clearRepoVisibilityCache,
  visibleRepoIds,
} from '../../src/repo-visibility.js'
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

async function readOwnerUserId(repoId: number): Promise<number | null> {
  const [row] = await database.orm
    .select({ ownerUserId: repos.ownerUserId })
    .from(repos)
    .where(eq(repos.id, repoId))
  return row?.ownerUserId === undefined || row.ownerUserId === null ? null : Number(row.ownerUserId)
}

async function memberUserIds(repoId: number): Promise<number[]> {
  const rows = await database.orm
    .select({ userId: repoMembers.userId })
    .from(repoMembers)
    .where(eq(repoMembers.repoId, repoId))
  return rows.map((row) => Number(row.userId)).sort((a, b) => a - b)
}

beforeAll(async () => {
  target = await createTestDatabase('beecodeai_t43849_backfill')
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
        repoName: 'Live Repo',
        ownerUserId: userId,
        users: [{ userId, role: 'maintainer' }],
        agentIds: [agentId, deletedAgentId],
      },
      {
        repoId: deletedRepoId,
        repoName: 'Deleted Repo',
        ownerUserId: userId,
        users: [{ userId, role: 'maintainer' }],
        agentIds: [agentId],
      },
    ],
  }
}

describe('backfill-repo-membership', () => {
  it('shipped map artifact parses and covers 46 production repos，存活条目均有 ownerUserId', async () => {
    const map = JSON.parse(
      await readFile(
        new URL('../../scripts/backfill-repo-membership-map.json', import.meta.url),
        'utf8',
      ),
    ) as MembershipMap
    expect(map.entries).toHaveLength(46)
    expect(map.entries.filter((entry) => entry.deleted)).toHaveLength(8)
    expect(map.entries.every((entry) => entry.users && entry.users.length > 0)).toBe(true)
    const live = map.entries.filter((entry) => entry.deleted !== true)
    expect(live.every((entry) => typeof entry.ownerUserId === 'number')).toBe(true)
    expect(live.every((entry) => typeof entry.repoName === 'string')).toBe(true)
  })

  it('plan：未映射 Repo 不动、软删 Repo 跳过、已有成员不重复、Agent 去重升序、owner 只填空', () => {
    const state = new Map<number, RepoMembershipState>([
      [
        liveRepoId,
        {
          repoId: liveRepoId,
          repoName: 'Live Repo',
          deletedAt: null,
          ownerUserId: null,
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
          ownerUserId: null,
          memberUserIds: [],
          agentIds: [],
        },
      ],
    ])
    const plan = planRepoMembership(buildMap(), state)
    const live = plan.repos.find((repo) => repo.repoId === liveRepoId)
    expect(live?.addMembers).toEqual([])
    expect(live?.setOwnerUserId).toBe(userId)
    expect(live?.agentIds).toEqual([agentId, deletedAgentId].sort((a, b) => a - b))
    const deleted = plan.repos.find((repo) => repo.repoId === deletedRepoId)
    expect(deleted?.skipped).toBe('repo-deleted')
    expect(plan.repos.find((repo) => repo.repoId === unmappedRepoId)).toBeUndefined()
  })

  it('plan 冲突：name 缺失/不一致、owner 未声明/不存在/不一致、用户不存在、重复条目都只报告', () => {
    const other = userId + 10000
    const map: MembershipMap = {
      entries: [
        { repoId: 1, repoName: 'R1', ownerUserId: userId },
        { repoId: 2, repoName: 'Wrong Name', ownerUserId: other },
        { repoId: 3, ownerUserId: other },
        { repoId: 4, repoName: 'R4', ownerUserId: userId },
        { repoId: 4 },
        { repoId: 5, repoName: 'R5' },
      ],
    }
    const make = (repoId: number, repoName: string): RepoMembershipState => ({
      repoId,
      repoName,
      deletedAt: null,
      ownerUserId: null,
      memberUserIds: [],
      agentIds: [],
    })
    const state = new Map<number, RepoMembershipState>([
      [1, make(1, 'R1')],
      [2, make(2, 'R2')],
      [3, make(3, 'R3')],
      [4, make(4, 'R4')],
      [5, make(5, 'R5')],
    ])
    const plan = planRepoMembership(map, state, { knownUserIds: new Set([userId]) })
    const kinds = plan.conflicts.map((conflict) => conflict.kind)
    expect(kinds).toContain('owner-user-not-found')
    expect(kinds).toContain('repo-name-mismatch')
    expect(kinds).toContain('repo-name-missing')
    expect(kinds).toContain('owner-unspecified')
    expect(kinds).toContain('duplicate-entry')
    expect(plan.repos.find((repo) => repo.repoId === 1)?.setOwnerUserId).toBe(userId)
    expect(plan.repos.find((repo) => repo.repoId === 3)?.setOwnerUserId).toBeNull()
    expect(plan.repos.find((repo) => repo.repoId === 4)?.setOwnerUserId).toBe(userId)
  })

  it('plan：已有 owner 不覆盖并报告 owner-mismatch；repoName 允许 名称 + #id 标签', () => {
    const other = userId + 10000
    const map: MembershipMap = {
      entries: [{ repoId: 7, repoName: 'R7 #7', ownerUserId: userId }],
    }
    const state = new Map<number, RepoMembershipState>([
      [
        7,
        {
          repoId: 7,
          repoName: 'R7',
          deletedAt: null,
          ownerUserId: other,
          memberUserIds: [],
          agentIds: [],
        },
      ],
    ])
    const plan = planRepoMembership(map, state, { knownUserIds: new Set([userId, other]) })
    expect(plan.repos[0]?.setOwnerUserId).toBeNull()
    expect(plan.conflicts.map((conflict) => conflict.kind)).toContain('owner-mismatch')
    expect(plan.conflicts.map((conflict) => conflict.kind)).not.toContain('repo-name-mismatch')
  })

  it('dry-run 不写库；--apply 单事务幂等写入 owner/成员/Agent，删除态 Agent 作为坏引用保留', async () => {
    const messages: string[] = []
    const dry = await runBackfillRepoMembership({
      orm: database.orm,
      map: buildMap(),
      apply: false,
      write: (value) => messages.push(value),
    })
    expect(dry.memberAdds).toBeGreaterThan(0)
    expect(dry.ownerSets).toBeGreaterThan(0)
    expect(messages.join('\n')).toContain('DRY-RUN')
    expect(await memberUserIds(liveRepoId)).toEqual([])
    expect(await readAgentIds(liveRepoId)).toEqual([])
    expect(await readOwnerUserId(liveRepoId)).toBeNull()

    await runBackfillRepoMembership({
      orm: database.orm,
      map: buildMap(),
      apply: true,
      at: 123,
      write: () => {},
    })
    expect(await memberUserIds(liveRepoId)).toEqual([userId])
    expect(await readAgentIds(liveRepoId)).toEqual([agentId, deletedAgentId].sort((a, b) => a - b))
    expect(await readOwnerUserId(liveRepoId)).toBe(userId)
    expect(await readAgentIds(deletedRepoId)).toEqual([])
    expect(await readOwnerUserId(deletedRepoId)).toBeNull()
    expect(await readAgentIds(unmappedRepoId)).toEqual([])

    // 第二次 apply 幂等：无新增、无重复写。
    const second = await runBackfillRepoMembership({
      orm: database.orm,
      map: buildMap(),
      apply: true,
      at: 456,
      write: () => {},
    })
    expect(second.memberAdds).toBe(0)
    expect(second.ownerSets).toBe(0)
    expect(second.agentAdds).toBe(0)
    expect(await memberUserIds(liveRepoId)).toEqual([userId])
  })

  it('回填后非超管成员可见、非超管 owner 可治理；未回填库 fail-closed', async () => {
    const [accessRepo] = await database.orm
      .insert(repos)
      .values({
        ownerUserId: null,
        name: 'Access Repo',
        repoType: 'git',
        createdAt: 1,
        updatedAt: 1,
      })
      .returning({ id: repos.id })
    const accessRepoId = accessRepo?.id ?? 0
    const map: MembershipMap = {
      entries: [
        {
          repoId: accessRepoId,
          repoName: 'Access Repo',
          ownerUserId: userId,
          users: [{ userId, role: 'member' }],
        },
      ],
    }
    await runBackfillRepoMembership({
      orm: database.orm,
      map,
      apply: true,
      at: 1,
      write: () => {},
    })
    const actor = { userId, isSuperAdmin: false }
    clearRepoVisibilityCache(userId)
    const visible = await visibleRepoIds(database.orm, actor)
    expect(visible.has(accessRepoId)).toBe(true)
    expect(visible.has(unmappedRepoId)).toBe(false)
    expect(await canGovernRepo(database.orm, actor, accessRepoId)).toBe(true)
    expect(await canReadRepo(database.orm, actor, unmappedRepoId)).toBe(false)
    clearRepoVisibilityCache(userId)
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
          setOwnerUserId: userId,
          agentIds: null,
        },
        {
          repoId: secondRepoId,
          repoName: 'Rollback B',
          skipped: null,
          addMembers: [{ userId, role: 'invalid' as unknown as MembershipRole }],
          setOwnerUserId: userId,
          agentIds: null,
        },
      ],
      conflicts: [],
      memberAdds: 2,
      ownerSets: 2,
      agentAdds: 0,
    }
    await expect(applyRepoMembershipPlan(database.orm, plan, 789)).rejects.toBeTruthy()
    expect(await memberUserIds(firstRepoId)).toEqual([])
    expect(await memberUserIds(secondRepoId)).toEqual([])
    expect(await readOwnerUserId(firstRepoId)).toBeNull()
    expect(await readOwnerUserId(secondRepoId)).toBeNull()
  })

  it('loadRepoMembershipState 读回现有 owner/成员/agentIds', async () => {
    const state = await loadRepoMembershipState(database.orm, [liveRepoId])
    const live = state.get(liveRepoId)
    expect(live?.ownerUserId).toBe(userId)
    expect(live?.memberUserIds).toEqual([userId])
    expect(live?.agentIds).toEqual([agentId, deletedAgentId].sort((a, b) => a - b))
  })
})
