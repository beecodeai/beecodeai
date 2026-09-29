import { eq } from 'drizzle-orm'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { registerAgentRoutes } from '../../src/agent-routes.js'
import { registerCollectionRoutes } from '../../src/collection-routes.js'
import { registerComputerRoutes } from '../../src/computer-routes.js'
import { registerCredentialRoutes } from '../../src/credential-routes.js'
import { openDatabase, type ServerDatabase } from '../../src/db/database.js'
import { repos } from '../../src/db/schema.js'
import { registerProviderRoutes } from '../../src/provider-routes.js'
import { registerRepoRoutes } from '../../src/repo-routes.js'
import type { HandlerCtx, RpcHandler } from '../../src/rpc.js'
import { createTestDatabase, type TestDatabase } from '../fixtures/postgres.js'

const handlers = new Map<string, RpcHandler>()
for (const register of [
  registerComputerRoutes,
  registerProviderRoutes,
  registerCredentialRoutes,
  registerRepoRoutes,
  registerCollectionRoutes,
  registerAgentRoutes,
])
  register((method, handler) => handlers.set(method, handler))

let target: TestDatabase
let database: ServerDatabase
let ctx: HandlerCtx

async function rpc(method: string, params: Record<string, unknown> = {}) {
  const handler = handlers.get(method)
  if (!handler) throw new Error(`Missing handler: ${method}`)
  return handler(ctx, params) as Promise<Record<string, unknown>>
}

beforeAll(async () => {
  target = await createTestDatabase('beecodeai_t541_resources')
  database = await openDatabase(target.appUrl)
  ctx = {
    deps: {
      db: database,
      internalUrl: 'http://server.test:9630',
      daemonClient: { health: async () => ({ computerId: 1 }) },
      coordinator: { enqueueComputer() {}, enqueueSession() {} },
    } as HandlerCtx['deps'],
    requestId: 'resource-postgres-test',
    humanPrincipal: { audience: 'human', userId: 1, authSessionId: 1 },
  }
})

afterAll(async () => {
  await database.close()
  await target.drop()
})

describe('resource routes on PostgreSQL', () => {
  it('stores structured fields natively while keeping Repo cache as JSON text', async () => {
    const computer = await rpc('computer/create', {
      name: 'Resource computer',
    })
    const computerId = computer.computerId as number
    const provider = await rpc('modelProvider/create', {
      name: 'Resource provider',
      apiKey: 'secret',
      anthropicUrl: 'https://provider.example.test',
      models: [{ id: 'model-a[1m]' }],
    })
    expect(provider).toMatchObject({
      apiKey: 'secret',
      hasApiKey: true,
      anthropicUrl: 'https://provider.example.test',
      modelApis: ['anthropic.messages'],
      models: [{ id: 'model-a[1m]' }],
    })

    const repo = await rpc('repo/create', {
      name: 'Resource repo',
      repoType: 'git',
      computerId,
      gitUrl: 'https://example.test/resource-repo.git',
      allowInitScript: true,
      workdirCacheJson: '{"version":1,"entries":[]}',
    })
    expect(repo).toMatchObject({
      allowInitScript: true,
      workdirCacheJson: '{"version":1,"entries":[]}',
      credentialIds: [],
    })
    const credential = await rpc('credential/create', {
      name: 'Resource credential',
      repoId: repo.id,
      files: [{ name: 'token.txt', content: 'abc', contentEncoding: 'utf8' }],
    })
    expect(credential).toMatchObject({ repoId: repo.id, autoMaterialize: false })
    await rpc('repo/setCredentialAutoMaterialize', {
      repoId: repo.id,
      credentialId: credential.id,
      enabled: true,
    })
    expect((await rpc('repo/get', { id: repo.id })).credentialIds).toEqual([credential.id])

    const collection = await rpc('collection/create', {
      name: 'Resource collection',
      repoIds: [repo.id, repo.id],
    })
    expect(collection.repoIds).toEqual([repo.id])

    const agent = await rpc('agent/create', {
      name: 'Resource agent',
      computerId,
      providerId: provider.id,
      modelId: 'model-a[1m]',
      modelApi: 'anthropic.messages',
      runtimeType: 'claude',
    })
    expect(agent).toMatchObject({
      computerId,
      providerId: provider.id,
      runtimeType: 'claude',
    })
  })
})

it('resolves request authors and creates the singleton system-test repo with Drizzle', async () => {
  const { resolveRequestAuthor } = await import('../../src/request-author-context.js')
  const { ensureSystemTestRepo } = await import('../../src/system-test-repo.js')
  const computer = await rpc('computer/create', { name: 'Author computer' })
  const agent = await rpc('agent/create', {
    name: 'Author agent',
    computerId: computer.computerId,
    runtimeType: 'claude',
  })
  const repoId = await ensureSystemTestRepo(database.orm)
  expect(await ensureSystemTestRepo(database.orm)).toBe(repoId)
  const [task] = await database.orm
    .insert((await import('../../src/db/schema.js')).tasks)
    .values({
      repoId,
      title: 'Author task',
      status: 'open',
      agentIds: [agent.id as number],
      createdAt: Date.now(),
      updatedAt: Date.now(),
    })
    .returning()
  const [session] = await database.orm
    .insert((await import('../../src/db/schema.js')).sessions)
    .values({
      taskId: task!.id,
      agentId: agent.id as number,
      computerId: computer.computerId as number,
      desiredState: 'active',
      createdAt: Date.now(),
      updatedAt: Date.now(),
    })
    .returning()
  await expect(resolveRequestAuthor({ ...ctx, agentPrincipal: undefined })).resolves.toEqual({
    type: 'human',
    id: 1,
    taskId: null,
  })
  await expect(
    resolveRequestAuthor({
      ...ctx,
      agentPrincipal: {
        audience: 'computer',
        computerId: computer.computerId as number,
        sessionId: session!.id,
        agentId: agent.id as number,
        taskId: task!.id,
      },
    }),
  ).resolves.toEqual({ type: 'agent', id: agent.id, taskId: task!.id })
})

it('persists and projects Agent Memory through PostgreSQL transactions', async () => {
  const memory = await import('../../src/services/agent-memory.js')
  const computer = await rpc('computer/create', { name: 'Memory computer' })
  const agent = await rpc('agent/create', {
    name: 'Memory agent',
    computerId: computer.computerId,
    runtimeType: 'claude',
  })
  const repoId = await (await import('../../src/system-test-repo.js')).ensureSystemTestRepo(
    database.orm,
  )
  // 43700 起 systemTest 库也按成员可见：把 access.userId 设为负责人。
  await database.orm.update(repos).set({ ownerUserId: 1 }).where(eq(repos.id, repoId))
  const [task] = await database.orm
    .insert((await import('../../src/db/schema.js')).tasks)
    .values({
      repoId,
      title: 'Memory task',
      status: 'open',
      agentIds: [agent.id as number],
      createdAt: Date.now(),
      updatedAt: Date.now(),
    })
    .returning()
  const actor = {
    author_type: 'agent' as const,
    author_id: agent.id as number,
    author_task_id: task!.id,
  }
  const access = { userId: 1, isSuperAdmin: false }
  const added = await memory.addAgentMemories(database.orm, {
    scope: 'agent',
    actor,
    access,
    name: 'PostgreSQL 原生资源可持久化记忆',
    contents: ['remember native PostgreSQL'],
  })
  expect(added.affected_memory_ids).toHaveLength(1)
  const state = await memory.listAgentMemoryState(database.orm, { actor, access })
  expect(state.memories).toMatchObject([
    { content: 'remember native PostgreSQL', scope: 'agent', status: 'active' },
  ])
  expect(
    await memory.reinforceAgentMemory(database.orm, {
      actor,
      access,
      id: added.affected_memory_ids[0]!,
      note: '用于原生 PostgreSQL 验证',
    }),
  ).toMatchObject({
    memory_id: added.affected_memory_ids[0],
    task_id: task!.id,
    agent_id: agent.id,
    note: '用于原生 PostgreSQL 验证',
  })
  expect(
    await memory.reinforceAgentMemory(database.orm, {
      actor,
      access,
      id: added.affected_memory_ids[0]!,
      note: '用于原生 PostgreSQL 验证',
    }),
  ).toMatchObject({
    memory_id: added.affected_memory_ids[0],
    task_id: task!.id,
    agent_id: agent.id,
    note: '用于原生 PostgreSQL 验证',
  })
})
