import { eq } from 'drizzle-orm'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { openDatabase, type ServerDatabase } from '../../src/db/database.js'
import { agents, computers, repoMembers, repos, users } from '../../src/db/schema.js'
import { registerRepoRoutes } from '../../src/repo-routes.js'
import type { HandlerCtx, RpcHandler } from '../../src/rpc.js'
import { createTestDatabase, type TestDatabase } from '../fixtures/postgres.js'

const handlers = new Map<string, RpcHandler>()
registerRepoRoutes((method, handler) => handlers.set(method, handler))

let target: TestDatabase
let database: ServerDatabase
let userA = 0
let userB = 0
let disabledUser = 0
let computerId = 0
let agentId = 0
let agentId2 = 0

async function rpc(
  method: string,
  params: Record<string, unknown> = {},
  humanUserId = userA,
): Promise<Record<string, unknown>> {
  const handler = handlers.get(method)
  if (!handler) throw new Error(`Missing handler: ${method}`)
  const ctx: HandlerCtx = {
    deps: { db: database } as unknown as HandlerCtx['deps'],
    requestId: 'repo-membership-test',
    humanPrincipal: { audience: 'human', userId: humanUserId, authSessionId: 1 },
  }
  return handler(ctx, params) as Promise<Record<string, unknown>>
}

async function rpcAsAgent(
  method: string,
  params: Record<string, unknown> = {},
): Promise<Record<string, unknown>> {
  const handler = handlers.get(method)
  if (!handler) throw new Error(`Missing handler: ${method}`)
  const ctx: HandlerCtx = {
    deps: { db: database } as unknown as HandlerCtx['deps'],
    requestId: 'repo-membership-agent-test',
    agentPrincipal: { audience: 'computer', computerId, sessionId: 1, taskId: 1, agentId },
  }
  return handler(ctx, params) as Promise<Record<string, unknown>>
}

function expectNoAgentIdsKey(value: unknown): void {
  if (Array.isArray(value)) {
    for (const item of value) expectNoAgentIdsKey(item)
    return
  }
  if (value && typeof value === 'object') {
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
      expect(key).not.toBe('agentIds')
      expectNoAgentIdsKey(item)
    }
  }
}

async function createRepo(name: string, injectedOwner?: number) {
  return rpc('repo/create', {
    name,
    repoType: 'git',
    gitUrl: `git@example/${name}.git`,
    ...(injectedOwner === undefined ? {} : { ownerUserId: injectedOwner }),
  })
}

async function readAgentIds(repoId: number): Promise<number[]> {
  const [row] = await database.orm
    .select({ agentIds: repos.agentIds })
    .from(repos)
    .where(eq(repos.id, repoId))
  return row?.agentIds ?? []
}

async function memberCount(repoId: number): Promise<number> {
  const rows = await database.orm
    .select({ id: repoMembers.id })
    .from(repoMembers)
    .where(eq(repoMembers.repoId, repoId))
  return rows.length
}

async function insertUser(label: string, status = 'active'): Promise<number> {
  const [row] = await database.orm
    .insert(users)
    .values({
      email: `${label.toLowerCase()}@example.test`,
      displayName: label,
      status,
      passwordHash: 'hash',
      createdAt: 1,
      updatedAt: 1,
    })
    .returning({ id: users.id })
  if (!row) throw new Error('user insert failed')
  return row.id
}

let agentInsertSeq = 0

async function insertAgentForUser(label: string, ownerUserId: number): Promise<number> {
  agentInsertSeq += 1
  const [computer] = await database.orm
    .insert(computers)
    .values({
      ownerUserId,
      name: `C-${label}-${agentInsertSeq}`,
      createdAt: 1,
      updatedAt: 1,
    })
    .returning({ id: computers.id })
  const [agent] = await database.orm
    .insert(agents)
    .values({
      computerId: computer?.id ?? 0,
      name: `A-${label}-${agentInsertSeq}`,
      description: '',
      runtimeType: 'claude',
      builtinModel: '',
      createdAt: 1,
      updatedAt: 1,
    })
    .returning({ id: agents.id })
  if (!agent) throw new Error('agent insert failed')
  return agent.id
}

beforeAll(async () => {
  target = await createTestDatabase('beecodeai_t43405_membership')
  database = await openDatabase(target.appUrl)
  userA = await insertUser('Owner')
  userB = await insertUser('Member')
  disabledUser = await insertUser('Disabled', 'disabled')
  const [computer] = await database.orm
    .insert(computers)
    .values({ ownerUserId: userA, name: 'C', createdAt: 1, updatedAt: 1 })
    .returning({ id: computers.id })
  computerId = computer?.id ?? 0
  const [a1] = await database.orm
    .insert(agents)
    .values({
      computerId,
      name: 'Agent 1',
      description: '',
      runtimeType: 'claude',
      builtinModel: '',
      createdAt: 1,
      updatedAt: 1,
    })
    .returning({ id: agents.id })
  agentId = a1?.id ?? 0
  const [a2] = await database.orm
    .insert(agents)
    .values({
      computerId,
      name: 'Agent 2',
      description: '',
      runtimeType: 'claude',
      builtinModel: '',
      createdAt: 1,
      updatedAt: 1,
    })
    .returning({ id: agents.id })
  agentId2 = a2?.id ?? 0
})

afterAll(async () => {
  await database.close()
  await target.drop()
})

describe('BASE-02 Repo owner 与成员', () => {
  it('Human 建 Repo：owner=自己、与 members 解耦（不自动写成员行）', async () => {
    const created = await createRepo('human-create')
    expect(created.ownerUserId).toBe(userA)
    expect(created.owner).toMatchObject({ userId: userA, status: 'active' })
    expect(created.members).toEqual([])
    expect(created.agents).toEqual([])
    expect(await memberCount(created.id as number)).toBe(0)
    expectNoAgentIdsKey(created)
  })

  it('Agent 建 Repo：owner = 其 Computer owner，且不写入 agentIds', async () => {
    const created = await rpcAsAgent('repo/create', {
      name: 'agent-create',
      repoType: 'git',
      gitUrl: 'git@example/agent-create.git',
    })
    expect(created.ownerUserId).toBe(userA)
    expect(created.owner).toMatchObject({ userId: userA })
    expect(created.agents).toEqual([])
    expect(await readAgentIds(created.id as number)).toEqual([])
  })

  it('repo/create 请求体注入 ownerUserId 被忽略，owner 只从 principal 派生', async () => {
    const created = await createRepo('injected-owner', userB)
    expect(created.ownerUserId).toBe(userA)
  })

  it('repo/update 改 owner 只限现任负责人，且不动 repoMembers', async () => {
    const repo = await createRepo('update-owner')
    await rpc('repo/addMember', { repoId: repo.id, userId: userB })
    const moved = await rpc('repo/update', { id: repo.id, ownerUserId: userB })
    expect(moved.ownerUserId).toBe(userB)
    expect(moved.owner).toMatchObject({ userId: userB })
    expect((moved.members as Record<string, unknown>[]).map((m) => m.userId)).toEqual([userB])
    // 已经不是负责人：不能清空/改负责人（避免自提权）。
    const denied = await rpc('repo/update', { id: repo.id, ownerUserId: null }).catch(
      (error: { code?: string }) => error,
    )
    expect(denied.code).toBe('PermissionDenied')
    // 现任负责人 userB：先校验目标用户存在，再清空。
    const rejected = await rpc('repo/update', { id: repo.id, ownerUserId: 999999 }, userB).catch(
      (error: { code?: string }) => error,
    )
    expect(rejected.code).toBe('ObjectNotFound')
    const cleared = await rpc('repo/update', { id: repo.id, ownerUserId: null }, userB)
    expect(cleared.ownerUserId).toBeNull()
    expect(cleared.owner).toBeNull()
  })

  it('addMember：重复冲突、user 不存在拒绝、disabled 可加入；removeMember 硬删后可重加', async () => {
    const repo = await createRepo('human-members')
    const added = await rpc('repo/addMember', { repoId: repo.id, userId: userB })
    expect(added).toMatchObject({ repoId: repo.id, userId: userB, role: 'member' })
    const duplicate = await rpc('repo/addMember', { repoId: repo.id, userId: userB }).catch(
      (error: { code?: string }) => error,
    )
    expect(duplicate.code).toBe('ObjectAlreadyExists')
    const missing = await rpc('repo/addMember', { repoId: repo.id, userId: 999999 }).catch(
      (error: { code?: string }) => error,
    )
    expect(missing.code).toBe('ObjectNotFound')
    const disabled = await rpc('repo/addMember', { repoId: repo.id, userId: disabledUser })
    expect(disabled.userId).toBe(disabledUser)

    const removed = await rpc('repo/removeMember', { repoId: repo.id, userId: userB })
    expect(removed.removed).toBe(true)
    const again = await rpc('repo/removeMember', { repoId: repo.id, userId: userB })
    expect(again.removed).toBe(false)
    const readded = await rpc('repo/addMember', { repoId: repo.id, userId: userB })
    expect(readded.userId).toBe(userB)
  })

  it('addAgent 去重与确定性升序；移除中间元素后再加仍升序', async () => {
    const repo = await createRepo('agent-set')
    expect(await rpc('repo/addAgent', { repoId: repo.id, agentId })).toMatchObject({
      agentId,
      added: true,
    })
    const duplicate = await rpc('repo/addAgent', { repoId: repo.id, agentId })
    expect(duplicate.added).toBe(false)
    await rpc('repo/addAgent', { repoId: repo.id, agentId: agentId2 })
    expect(await readAgentIds(repo.id as number)).toEqual([agentId, agentId2])
    await rpc('repo/removeAgent', { repoId: repo.id, agentId })
    expect(await readAgentIds(repo.id as number)).toEqual([agentId2])
    const readded = await rpc('repo/addAgent', { repoId: repo.id, agentId })
    expect(readded.added).toBe(true)
    expect(await readAgentIds(repo.id as number)).toEqual([agentId, agentId2])
  })

  it('并发 addAgent 不丢写（Repo 行锁）', async () => {
    const repo = await createRepo('agent-concurrency')
    await Promise.all([
      rpc('repo/addAgent', { repoId: repo.id, agentId }),
      rpc('repo/addAgent', { repoId: repo.id, agentId: agentId2 }),
    ])
    expect(await readAgentIds(repo.id as number)).toEqual([agentId, agentId2])
  })

  it('坏引用保留：先加入后软删 Agent，raw 仍含 ID，读取 status != active，list 只计 active', async () => {
    const repo = await createRepo('bad-ref')
    await rpc('repo/addAgent', { repoId: repo.id, agentId })
    await database.orm.update(agents).set({ deletedAt: 1 }).where(eq(agents.id, agentId))
    try {
      expect(await readAgentIds(repo.id as number)).toContain(agentId)
      const detail = await rpc('repo/get', { id: repo.id })
      const list = detail.agents as Array<Record<string, unknown>>
      expect(list).toHaveLength(1)
      expect(list[0]).toMatchObject({ agentId, status: 'unavailable' })
      const all = await rpc('repo/list')
      const item = (all.items as Record<string, unknown>[]).find((row) => row.id === repo.id)
      expect(item?.agentCount).toBe(0)
      const removed = await rpc('repo/removeAgent', { repoId: repo.id, agentId })
      expect(removed.removed).toBe(true)
    } finally {
      await database.orm.update(agents).set({ deletedAt: null }).where(eq(agents.id, agentId))
    }
  })

  it('读侧过滤：owner 非成员的 Agent 与悬空 id 都不返回，raw agentIds 保留', async () => {
    const repo = await createRepo('read-filter')
    const outsiderAgent = await insertAgentForUser('Outsider', userB)
    const danglingId = 99999999
    await database.orm
      .update(repos)
      .set({ agentIds: [outsiderAgent, danglingId], updatedAt: 1 })
      .where(eq(repos.id, repo.id as number))
    const detail = await rpc('repo/get', { id: repo.id })
    expect(detail.agents).toEqual([])
    expect(await readAgentIds(repo.id as number)).toEqual([outsiderAgent, danglingId])
  })

  it('写清理：移除成员后其 Agent 从 repos.agentIds 与 repo/get 一并消失', async () => {
    const repo = await createRepo('cleanup-member')
    const memberAgent = await insertAgentForUser('Cleanup', userB)
    await rpc('repo/addMember', { repoId: repo.id, userId: userB })
    await rpc('repo/addAgent', { repoId: repo.id, agentId: memberAgent }, userB)
    expect(((await rpc('repo/get', { id: repo.id })).agents as unknown[]).length).toBe(1)
    const removed = await rpc('repo/removeMember', { repoId: repo.id, userId: userB })
    expect(removed.removed).toBe(true)
    expect(await readAgentIds(repo.id as number)).toEqual([])
    expect((await rpc('repo/get', { id: repo.id })).agents).toEqual([])
  })

  it('负责人自退成员行：其 Agent 不清（负责人仍是库成员）', async () => {
    const repo = await createRepo('owner-self-exit')
    const ownerAgent = await insertAgentForUser('OwnerSelf', userA)
    await rpc('repo/addAgent', { repoId: repo.id, agentId: ownerAgent })
    await rpc('repo/addMember', { repoId: repo.id, userId: userA })
    const removed = await rpc('repo/removeMember', { repoId: repo.id, userId: userA })
    expect(removed.removed).toBe(true)
    expect(await readAgentIds(repo.id as number)).toEqual([ownerAgent])
    expect(((await rpc('repo/get', { id: repo.id })).agents as unknown[]).length).toBe(1)
  })

  it('移除成员与 addAgent 并发不丢写（repo 行锁）', async () => {
    const repo = await createRepo('cleanup-race')
    const memberAgent = await insertAgentForUser('RaceMember', userB)
    const ownerAgent = await insertAgentForUser('RaceOwner', userA)
    await rpc('repo/addMember', { repoId: repo.id, userId: userB })
    await rpc('repo/addAgent', { repoId: repo.id, agentId: memberAgent }, userB)
    await Promise.all([
      rpc('repo/removeMember', { repoId: repo.id, userId: userB }),
      rpc('repo/addAgent', { repoId: repo.id, agentId: ownerAgent }),
    ])
    const ids = await readAgentIds(repo.id as number)
    expect(ids).toContain(ownerAgent)
    expect(ids).not.toContain(memberAgent)
  })

  it('addAgent 拒绝不可用 Agent；校验失败不修改数组', async () => {
    const repo = await createRepo('reject-unusable')
    const [ghost] = await database.orm
      .insert(computers)
      .values({ ownerUserId: userA, name: 'Ghost', deletedAt: 1, createdAt: 1, updatedAt: 1 })
      .returning({ id: computers.id })
    const [ghostAgent] = await database.orm
      .insert(agents)
      .values({
        computerId: ghost?.id ?? 0,
        name: 'Ghost Agent',
        description: '',
        runtimeType: 'claude',
        builtinModel: '',
        createdAt: 1,
        updatedAt: 1,
      })
      .returning({ id: agents.id })
    const rejected = await rpc('repo/addAgent', {
      repoId: repo.id,
      agentId: ghostAgent?.id,
    }).catch((error: { code?: string }) => error)
    expect(rejected.code).toBe('ObjectNotFound')
    expect(await readAgentIds(repo.id as number)).toEqual([])
  })

  it('repo/list 计数：humanMemberCount = repoMembers 行数（owner 不排除）、agentCount = active', async () => {
    const repo = await createRepo('counts')
    await rpc('repo/addMember', { repoId: repo.id, userId: userA })
    await rpc('repo/addMember', { repoId: repo.id, userId: userB })
    await rpc('repo/addAgent', { repoId: repo.id, agentId })
    await rpc('repo/addAgent', { repoId: repo.id, agentId: agentId2 })
    const list = await rpc('repo/list')
    const item = (list.items as Record<string, unknown>[]).find((row) => row.id === repo.id)
    expect(item?.humanMemberCount).toBe(2)
    expect(item?.agentCount).toBe(2)
    expectNoAgentIdsKey(list)
  })

  it('对外投影递归不含 agentIds 物理字段名', async () => {
    const repo = await createRepo('no-physical-key')
    expectNoAgentIdsKey(repo)
    const detail = await rpc('repo/get', { id: repo.id })
    expectNoAgentIdsKey(detail)
    const updated = await rpc('repo/update', { id: repo.id, description: 'x' })
    expectNoAgentIdsKey(updated)
  })

  it('repo/create 唯一名冲突不产生新行', async () => {
    const before = await database.orm.select({ id: repos.id }).from(repos)
    const duplicate = await rpc('repo/create', {
      name: 'human-create',
      repoType: 'git',
      gitUrl: 'git@example/dup.git',
    }).catch((error: { code?: string }) => error)
    expect(duplicate.code).toBe('ObjectAlreadyExists')
    const after = await database.orm.select({ id: repos.id }).from(repos)
    expect(after.length).toBe(before.length)
  })
})
