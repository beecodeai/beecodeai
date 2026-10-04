import { eq } from 'drizzle-orm'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { AccessChanges } from '../../src/access-changes.js'
import { registerAgentRoutes } from '../../src/agent-routes.js'
import { CommittedChangePublisher } from '../../src/committed-changes.js'
import { openDatabase, type ServerDatabase } from '../../src/db/database.js'
import {
  agents,
  authSessions,
  computers,
  modelProviders,
  repoMembers,
  repos,
  sessions,
  taskEvents,
  tasks,
  users,
} from '../../src/db/schema.js'
import { GlobalEventPublisher } from '../../src/global-events.js'
import { HumanAuthService } from '../../src/human-auth.js'
import { registerHumanAuthRoutes } from '../../src/human-auth-routes.js'
import { HumanSessionRevocations } from '../../src/human-session-revocations.js'
import { registerRepoRoutes } from '../../src/repo-routes.js'
import type { HandlerCtx, RpcHandler } from '../../src/rpc.js'
import { assertAllowedTaskAgentIds } from '../../src/task-collaboration.js'
import { TaskEventPublisher } from '../../src/task-event-publisher.js'
import { createTestDatabase, type TestDatabase } from '../fixtures/postgres.js'

const handlers = new Map<string, RpcHandler>()
registerRepoRoutes((method, handler) => handlers.set(method, handler))
registerAgentRoutes((method, handler) => handlers.set(method, handler))
registerHumanAuthRoutes((method, handler) => handlers.set(method, handler))

const committedChanges = new CommittedChangePublisher(
  new GlobalEventPublisher(),
  new TaskEventPublisher(),
)
const coordinator = { enqueueTask: async () => undefined, enqueueSession: async () => undefined }
const humanSessionRevocations = new HumanSessionRevocations()
const accessChanges = new AccessChanges()
function testDeps(): HandlerCtx['deps'] {
  return {
    db: database,
    committedChanges,
    coordinator,
    humanSessionRevocations,
    accessChanges,
    humanAuth: new HumanAuthService(database.orm, {
      publicUrl: 'http://test',
      sessionRevocations: humanSessionRevocations,
    }),
  } as unknown as HandlerCtx['deps']
}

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
    deps: testDeps(),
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
    deps: testDeps(),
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

/** 为指定 owner 插一个 Provider（anthropic.messages 可用），返回 id。 */
async function insertProviderForUser(label: string, ownerUserId: number, modelId: string) {
  const [provider] = await database.orm
    .insert(modelProviders)
    .values({
      ownerUserId,
      name: `P-${label}`,
      apiKey: '',
      anthropicUrl: 'https://example.test/anthropic',
      models: [{ id: modelId }],
      createdAt: 1,
      updatedAt: 1,
    })
    .returning({ id: modelProviders.id })
  if (!provider) throw new Error('provider insert failed')
  return provider.id
}

/** 把 Agent 指向某 Provider 的某个模型。 */
async function setAgentModel(agentId: number, providerId: number, modelId: string) {
  await database.orm
    .update(agents)
    .set({ providerId, modelId, modelApi: 'anthropic.messages', builtinModel: '' })
    .where(eq(agents.id, agentId))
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

describe('AUTH-01 撤权/停用/降级', () => {
  it('移除成员：清其在开放 Task 的引用、结束 Session，并清库 Agent 名单', async () => {
    const repo = await createRepo('auth01-cascade')
    const memberAgent = await insertAgentForUser('Cascade', userB)
    await rpc('repo/addMember', { repoId: repo.id, userId: userB })
    await rpc('repo/addAgent', { repoId: repo.id, agentId: memberAgent }, userB)
    const [agentRow] = await database.orm
      .select({ computerId: agents.computerId })
      .from(agents)
      .where(eq(agents.id, memberAgent))
    const [task] = await database.orm
      .insert(tasks)
      .values({
        repoId: repo.id as number,
        title: 'Cascade',
        status: 'open',
        agentIds: [memberAgent],
        executorAgentId: memberAgent,
        reviewerAgentId: memberAgent,
        ownerUserId: userB,
        recurringAgentIds: [memberAgent],
        isRecurring: true,
        createdAt: 1,
        updatedAt: 1,
      })
      .returning({ id: tasks.id })
    if (!task) throw new Error('task insert failed')
    const [session] = await database.orm
      .insert(sessions)
      .values({
        taskId: task.id,
        agentId: memberAgent,
        computerId: agentRow?.computerId ?? 0,
        desiredState: 'active',
        createdAt: 1,
        updatedAt: 1,
      })
      .returning({ id: sessions.id })
    if (!session) throw new Error('session insert failed')

    expect((await rpc('repo/removeMember', { repoId: repo.id, userId: userB })).removed).toBe(true)

    const [after] = await database.orm.select().from(tasks).where(eq(tasks.id, task.id))
    expect(after?.agentIds).toEqual([])
    expect(after?.pausedAgentIds).toEqual([])
    expect(after?.executorAgentId).toBeNull()
    expect(after?.reviewerAgentId).toBeNull()
    expect(after?.recurringAgentIds).toEqual([])
    expect(after?.isRecurring).toBe(false)
    // 负责人不因成员被移除而改变
    expect(Number(after?.ownerUserId)).toBe(userB)
    const [afterSession] = await database.orm
      .select()
      .from(sessions)
      .where(eq(sessions.id, session.id))
    expect(afterSession?.desiredState).toBe('ended')
    expect(afterSession?.desiredReason).toBe('agent_paused')
    const events = await database.orm
      .select({ type: taskEvents.type })
      .from(taskEvents)
      .where(eq(taskEvents.taskId, task.id))
    expect(events.some((event) => event.type === 'agents_updated')).toBe(true)
    expect(await readAgentIds(repo.id as number)).toEqual([])
    expect((await rpc('repo/removeMember', { repoId: repo.id, userId: userB })).removed).toBe(false)
  })

  it('负责人自退：不清其 Agent 在任务里的引用', async () => {
    const repo = await createRepo('auth01-owner-self')
    const ownerAgent = await insertAgentForUser('OwnerSelf2', userA)
    await rpc('repo/addAgent', { repoId: repo.id, agentId: ownerAgent })
    const [task] = await database.orm
      .insert(tasks)
      .values({
        repoId: repo.id as number,
        title: 'Keep',
        status: 'open',
        agentIds: [ownerAgent],
        createdAt: 1,
        updatedAt: 1,
      })
      .returning({ id: tasks.id })
    if (!task) throw new Error('task insert failed')
    await rpc('repo/removeMember', { repoId: repo.id, userId: userA })
    const [after] = await database.orm.select().from(tasks).where(eq(tasks.id, task.id))
    expect(after?.agentIds).toEqual([ownerAgent])
  })

  it('停用 owner 的 Agent 不能被新增到任务（超管也不放行，存量放行）', async () => {
    const repo = await createRepo('auth01-guard')
    const disabledAgent = await insertAgentForUser('DisabledAgent', disabledUser)
    await rpc('repo/addMember', { repoId: repo.id, userId: disabledUser })
    await database.orm
      .update(repos)
      .set({ agentIds: [disabledAgent] })
      .where(eq(repos.id, repo.id as number))
    const run = (memberIds: number[], actor: { userId: number; isSuperAdmin: boolean }) =>
      database.orm.transaction((tx) =>
        assertAllowedTaskAgentIds(tx, {
          actor,
          repoId: repo.id as number,
          memberIds,
          agentIds: [disabledAgent],
        }),
      )
    await expect(run([], { userId: userA, isSuperAdmin: false })).rejects.toMatchObject({
      code: 'AgentNotAvailable',
    })
    await expect(run([], { userId: userA, isSuperAdmin: true })).rejects.toMatchObject({
      code: 'AgentNotAvailable',
    })
    await expect(
      run([disabledAgent], { userId: userA, isSuperAdmin: true }),
    ).resolves.toBeUndefined()
  })

  it('agent/list availableOnly 过滤停用 owner；默认列表保留并标 disabled', async () => {
    const disabledAgent = await insertAgentForUser('ListDisabled', disabledUser)
    const activeAgent = await insertAgentForUser('ListActive', userA)
    const all = await rpc('agent/list', {}, userA)
    const allItems = all.items as Array<Record<string, unknown>>
    expect(allItems.find((item) => item.id === disabledAgent)).toMatchObject({
      ownerStatus: 'disabled',
    })
    expect(allItems.find((item) => item.id === activeAgent)).toMatchObject({
      ownerStatus: 'active',
    })
    const eligible = await rpc('agent/list', { availableOnly: true }, userA)
    const eligibleIds = (eligible.items as Array<Record<string, unknown>>).map((item) => item.id)
    expect(eligibleIds).not.toContain(disabledAgent)
    expect(eligibleIds).toContain(activeAgent)
  })

  it('agent/list 默认与 overview 都展示他人电脑 Agent 的 Provider 与模型', async () => {
    const providerId = await insertProviderForUser('Shared', userB, 'shared-model-v1')
    const sharedAgent = await insertAgentForUser('SharedModel', userB)
    await setAgentModel(sharedAgent, providerId, 'shared-model-v1')
    const builtinAgent = await insertAgentForUser('BuiltinOnly', userB)

    const providerFields = {
      modelProviderName: 'P-Shared',
      modelKind: 'provider',
      modelName: 'shared-model-v1',
    }
    const builtinFields = {
      modelProviderName: null,
      modelKind: 'builtin',
      modelName: null,
    }

    // actor 是普通用户 userA，看 userB 电脑上的 Agent 也应拿到可展示的模型信息。
    const list = await rpc('agent/list', {}, userA)
    const listItems = list.items as Array<Record<string, unknown>>
    expect(listItems.find((item) => item.id === sharedAgent)).toMatchObject(providerFields)
    expect(listItems.find((item) => item.id === builtinAgent)).toMatchObject(builtinFields)

    const overview = await rpc('agent/list', { view: 'overview' }, userA)
    const overviewItems = overview.items as Array<Record<string, unknown>>
    expect(overviewItems.find((item) => item.id === sharedAgent)).toMatchObject(providerFields)
    expect(overviewItems.find((item) => item.id === builtinAgent)).toMatchObject(builtinFields)
  })
})

describe('AUTH-01 停用/降级级联', () => {
  it('停用用户：清其所有库的开放 Task 引用并结束 Session，保留库成员/库 Agent 名单', async () => {
    const repo = await createRepo('auth01-disable')
    const disAgent = await insertAgentForUser('DisableCascade', disabledUser)
    const [agentRow] = await database.orm
      .select({ computerId: agents.computerId })
      .from(agents)
      .where(eq(agents.id, disAgent))
    await rpc('repo/addMember', { repoId: repo.id, userId: disabledUser })
    await database.orm
      .update(repos)
      .set({ agentIds: [disAgent] })
      .where(eq(repos.id, repo.id as number))
    const [task] = await database.orm
      .insert(tasks)
      .values({
        repoId: repo.id as number,
        title: 'DisableCascade',
        status: 'open',
        agentIds: [disAgent],
        executorAgentId: disAgent,
        ownerUserId: disabledUser,
        createdAt: 1,
        updatedAt: 1,
      })
      .returning({ id: tasks.id })
    if (!task) throw new Error('task insert failed')
    const [session] = await database.orm
      .insert(sessions)
      .values({
        taskId: task.id,
        agentId: disAgent,
        computerId: agentRow?.computerId ?? 0,
        desiredState: 'active',
        createdAt: 1,
        updatedAt: 1,
      })
      .returning({ id: sessions.id })
    if (!session) throw new Error('session insert failed')
    await database.orm
      .insert(authSessions)
      .values({ userId: disabledUser, tokenHash: Buffer.from('session-token'), createdAt: 1 })
    const revoked: number[][] = []
    const unsubscribe = humanSessionRevocations.subscribe((ids) => revoked.push(ids))

    const result = await rpc('user/disable', { id: disabledUser, disabled: true }, userA)
    unsubscribe()

    expect(result.status).toBe('disabled')
    expect(await memberCount(repo.id as number)).toBe(1)
    expect(await readAgentIds(repo.id as number)).toEqual([disAgent])
    const [after] = await database.orm.select().from(tasks).where(eq(tasks.id, task.id))
    expect(after?.agentIds).toEqual([])
    expect(after?.executorAgentId).toBeNull()
    // 负责人不因用户被停用而改变
    expect(Number(after?.ownerUserId)).toBe(disabledUser)
    const [afterSession] = await database.orm
      .select()
      .from(sessions)
      .where(eq(sessions.id, session.id))
    expect(afterSession?.desiredState).toBe('ended')
    expect(revoked.length).toBe(1)
  })

  it('降级超管：只清“仅超管可见库”的开放 Task 引用，成员/负责库不动', async () => {
    await database.orm.update(users).set({ isSuperAdmin: true }).where(eq(users.id, userA))
    await database.orm.update(users).set({ isSuperAdmin: true }).where(eq(users.id, userB))
    const lostRepo = await rpc(
      'repo/create',
      { name: 'auth01-downgrade-lost', repoType: 'git', gitUrl: 'git@example/lost.git' },
      userB,
    )
    const [lostTask] = await database.orm
      .insert(tasks)
      .values({
        repoId: lostRepo.id as number,
        title: 'Lost',
        status: 'open',
        agentIds: [agentId],
        ownerUserId: userA,
        createdAt: 1,
        updatedAt: 1,
      })
      .returning({ id: tasks.id })
    const keptRepo = await createRepo('auth01-downgrade-keep')
    const [keptTask] = await database.orm
      .insert(tasks)
      .values({
        repoId: keptRepo.id as number,
        title: 'Keep',
        status: 'open',
        agentIds: [agentId],
        ownerUserId: userA,
        createdAt: 1,
        updatedAt: 1,
      })
      .returning({ id: tasks.id })
    if (!lostTask || !keptTask) throw new Error('task insert failed')

    await rpc('user/setSuperAdmin', { id: userA, isSuperAdmin: false }, userA)

    const [lostAfter] = await database.orm.select().from(tasks).where(eq(tasks.id, lostTask.id))
    expect(lostAfter?.agentIds).toEqual([])
    const [keptAfter] = await database.orm.select().from(tasks).where(eq(tasks.id, keptTask.id))
    expect(keptAfter?.agentIds).toEqual([agentId])
    await database.orm.update(users).set({ isSuperAdmin: false }).where(eq(users.id, userB))
  })
})

describe('AUTH-01 setSuperAdmin no-op', () => {
  it('对非超管调用 setSuperAdmin(false) 不修改任务行', async () => {
    const repo = await createRepo('auth01-superadmin-noop')
    const [task] = await database.orm
      .insert(tasks)
      .values({
        repoId: repo.id as number,
        title: 'Noop',
        status: 'open',
        ownerUserId: userB,
        createdAt: 1,
        updatedAt: 1,
      })
      .returning({ id: tasks.id })
    if (!task) throw new Error('task insert failed')
    await rpc('user/setSuperAdmin', { id: userB, isSuperAdmin: false }, userA)
    const [after] = await database.orm.select().from(tasks).where(eq(tasks.id, task.id))
    expect(after?.ownerUserId).toBe(userB)
  })
})
