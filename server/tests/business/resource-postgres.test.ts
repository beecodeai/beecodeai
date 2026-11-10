import { sql } from 'drizzle-orm'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { registerAgentRoutes } from '../../src/agent-routes.js'
import { registerComputerRoutes } from '../../src/computer-routes.js'
import { registerCredentialRoutes } from '../../src/credential-routes.js'
import { openDatabase, type ServerDatabase } from '../../src/db/database.js'
import { GlobalEventPublisher } from '../../src/global-events.js'
import { registerProviderRoutes } from '../../src/provider-routes.js'
import { registerRepoRoutes } from '../../src/repo-routes.js'
import type { HandlerCtx, RpcHandler } from '../../src/rpc.js'
import { createSecretBox } from '../../src/secret-box.js'
import { registerTeamRoutes } from '../../src/team-routes.js'
import {
  createTestDatabase,
  installTestSessionScopeFill,
  seedTestTeamDefaults,
  type TestDatabase,
} from '../fixtures/postgres.js'

const handlers = new Map<string, RpcHandler>()
for (const register of [
  registerComputerRoutes,
  registerProviderRoutes,
  registerCredentialRoutes,
  registerRepoRoutes,
  registerTeamRoutes,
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
  await seedTestTeamDefaults(database)
  await installTestSessionScopeFill(database)
  ctx = {
    deps: {
      db: database,
      secretBox: createSecretBox(),
      internalUrl: 'http://server.test:9630',
      daemonClient: { health: async () => ({ computerId: 1 }) },
      coordinator: { enqueueComputer() {}, enqueueSession() {} },
      globalEvents: new GlobalEventPublisher(),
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
    expect(provider).not.toHaveProperty('apiKey')
    expect(provider).toMatchObject({
      hasApiKey: true,
      anthropicUrl: 'https://provider.example.test',
      modelApis: ['anthropic.messages'],
      models: [{ id: 'model-a[1m]' }],
    })

    const team = await rpc('team/create', { name: 'Resource team' })
    const repo = await rpc('repo/create', {
      teamId: team.id,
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
    })
    const credential = await rpc('credential/create', {
      name: 'Resource credential',
      scope: 'team',
      teamId: team.id,
      files: [{ name: 'token.txt', content: 'abc', contentEncoding: 'utf8' }],
    })
    expect(credential).toMatchObject({ teamId: team.id, autoMaterialize: false })
    await rpc('credential/update', { id: credential.id, autoMaterialize: true })
    expect((await rpc('credential/get', { id: credential.id })).autoMaterialize).toBe(true)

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

it('credential/update moves personal→team and team→team, never team→personal', async () => {
  await database.orm.execute(
    sql`INSERT INTO "users" ("id","account","displayName","status","passwordHash","isSuperAdmin","createdAt","updatedAt") VALUES (1,'credential-move@test','Credential Move','active','x',false,1,1) ON CONFLICT DO NOTHING`,
  )
  const team = await rpc('team/create', { name: 'Credential move team A' })
  const team2 = await rpc('team/create', { name: 'Credential move team B' })
  const personal = await rpc('credential/create', {
    name: 'Credential move personal',
    scope: 'personal',
  })

  const movedToTeam = await rpc('credential/update', { id: personal.id, teamId: team.id })
  expect(movedToTeam.teamId).toBe(team.id)
  expect(movedToTeam.ownerUserId).toBeNull()

  const movedToTeam2 = await rpc('credential/update', { id: personal.id, teamId: team2.id })
  expect(movedToTeam2.teamId).toBe(team2.id)

  await expect(rpc('credential/update', { id: personal.id, teamId: null })).rejects.toMatchObject({
    code: 'InvalidParams',
  })
})

it('resolves request authors and creates the singleton system team with Drizzle', async () => {
  const { resolveRequestAuthor } = await import('../../src/request-author-context.js')
  const { ensureSystemTeam } = await import('../../src/system-team.js')
  const { sql } = await import('drizzle-orm')
  await database.orm.execute(
    sql`INSERT INTO "users" ("id","account","displayName","status","passwordHash","isSuperAdmin","createdAt","updatedAt") VALUES (9,'system-team@test','系统管理员','active','x',true,1,1) ON CONFLICT DO NOTHING`,
  )
  const computer = await rpc('computer/create', { name: 'Author computer' })
  const agent = await rpc('agent/create', {
    name: 'Author agent',
    computerId: computer.computerId,
    runtimeType: 'claude',
  })
  const systemTeamId = await ensureSystemTeam(database.orm)
  expect(await ensureSystemTeam(database.orm)).toBe(systemTeamId)
  const [task] = await database.orm
    .insert((await import('../../src/db/schema.js')).tasks)
    .values({
      repoId: 1,
      teamId: systemTeamId,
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
    type: 'user',
    id: 1,
    taskId: null,
  })
  await expect(
    resolveRequestAuthor({
      ...ctx,
      agentPrincipal: {
        audience: 'computer',
        computerId: computer.computerId as number,
        ownerIsReadOnly: false,
        sessionId: session!.id,
        agentId: agent.id as number,
        taskId: task!.id,
      },
    }),
  ).resolves.toEqual({ type: 'agent', id: agent.id, taskId: task!.id })
})
