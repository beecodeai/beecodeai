import { randomUUID } from 'node:crypto'
import { rmSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import { join } from 'node:path'
import { eq } from 'drizzle-orm'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { deleteAcceptanceRunAgents } from '../../src/acceptance-fixture-agent.js'
import { buildApp } from '../../src/app-builder.js'
import { agents, tasks } from '../../src/db/schema.js'
import { createServerDependencies } from '../../src/dependencies.js'
import { toNodeHandler } from '../../src/http-bridge.js'
import { createRouter } from '../../src/router-setup.js'
import { type OpenTestDatabase, openTestDatabase } from '../fixtures/postgres.js'

let target: OpenTestDatabase
let server: Server
let baseUrl: string
let attachmentDir: string

beforeEach(async () => {
  target = await openTestDatabase('acceptance_agent_visibility')
  attachmentDir = join(process.cwd(), 'tmp', `acceptance-agent-${randomUUID()}`)
  const deps = createServerDependencies(target.database, {
    publicUrl: 'https://center.example.test',
    attachmentDir,
  })
  server = createServer(
    toNodeHandler(buildApp({ deps, router: createRouter(), version: 'test' }), deps),
  )
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('missing address')
  baseUrl = `http://127.0.0.1:${address.port}`
  await target.client.query(`
    INSERT INTO "computers" ("id", "name", "createdAt", "updatedAt")
    VALUES (1, 'C', 1, 1);
    INSERT INTO "acceptanceRuns"
      ("id", "profile", "rounds", "targets", "status", "environment", "ownedResources",
       "summary", "cleanup", "createdAt", "updatedAt")
    VALUES
      (1, 'quick', 1,
       '[{"computerId":1,"runtimeType":"claude","model":{"kind":"builtin","modelId":"sonnet"}}]'::jsonb,
       'running',
       '{"serverBuildId":null,"computers":[{"computerId":1,"instanceId":"instance-1","buildId":null,"platform":"linux","arch":"x64","runtimes":[{"runtimeType":"claude","version":null}]}]}'::jsonb,
       '{"agentIds":[2],"tasks":[],"sessionIds":[],"workfileIds":[]}'::jsonb,
       '{"total":0,"passed":0,"failed":0,"formalEligible":false}'::jsonb,
       '{"failureCount":0,"lastFailure":null,"confirmedAt":null}'::jsonb,
       1, 1);
    INSERT INTO "agents"
      ("id", "computerId", "name", "description", "providerId", "runtimeType",
       "builtinModel", "order", "acceptanceRunId", "createdAt", "updatedAt")
    VALUES
      (1, 1, 'Ordinary', '', NULL, 'claude', '', NULL, NULL, 1, 1),
      (2, 1, 'Hidden acceptance', '', NULL, 'claude', '', NULL, 1, 1, 1);
  `)
  await target.syncIdentities()
})

afterEach(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()))
  await target.cleanup()
  rmSync(attachmentDir, { recursive: true, force: true })
})

async function rpc(method: string, params: unknown = {}) {
  const response = await fetch(`${baseUrl}/api/${method}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(params),
  })
  return { response, body: (await response.json()) as Record<string, unknown> }
}

it('keeps acceptance Agents invisible to every ordinary Agent CRUD route', async () => {
  const listed = await rpc('agent/list')
  expect(listed.response.status).toBe(200)
  expect(listed.body.items).toEqual([expect.objectContaining({ id: 1, name: 'Ordinary' })])
  expect((listed.body.items as Record<string, unknown>[])[0]).not.toHaveProperty('acceptanceRunId')

  const ordinary = await rpc('agent/get', { id: 1 })
  expect(ordinary.response.status).toBe(200)
  expect(ordinary.body).not.toHaveProperty('acceptanceRunId')

  for (const [method, params] of [
    ['agent/get', { id: 2 }],
    ['agent/update', { id: 2, name: 'Exposed' }],
    ['agent/delete', { id: 2 }],
    ['agent/copy', { id: 2, name: 'Copy', computerId: 1 }],
  ] as const) {
    const result = await rpc(method, params)
    expect(result.response.status).toBe(404)
    expect(result.body).toMatchObject({ code: 'ObjectNotFound' })
  }

  expect(
    (await target.database.orm.select().from(agents).where(eq(agents.id, 2)))[0],
  ).toMatchObject({ name: 'Hidden acceptance' })
})

it('rejects every ordinary execution path that targets an acceptance Agent', async () => {
  await rpc('repo/create', {
    name: 'Ordinary repo',
    repoType: 'git',
    gitUrl: 'git@example.test:ordinary.git',
  })
  const task = await rpc('task/create', { repoId: 1, title: 'Ordinary task' })
  const taskId = Number(task.body.id)

  const results = [
    await rpc('comment/create', {
      taskId,
      content: 'join [@hidden](mention://agent/2)',
      attachmentRefs: [],
    }),
    await rpc('task/updateAgents', {
      id: taskId,
      changes: [{ action: 'assign_agent', agentId: 2 }],
    }),
    await rpc('agent/selfTest', { agentId: 2 }),
    await rpc('memory/list', { authorType: 'human', scopes: ['agent'], agentId: 2 }),
    await rpc('memory/add', {
      authorType: 'human',
      scope: 'agent',
      agentId: 2,
      contents: ['must not attach to a hidden Agent'],
    }),
  ]
  for (const result of results) {
    expect(result.response.status).toBe(404)
    expect(result.body).toMatchObject({ code: 'ObjectNotFound' })
  }

  expect((await rpc('task/get', { id: taskId })).body).toMatchObject({ agentIds: [] })
})

it('refuses to delete an acceptance Agent referenced outside its owned fixtures', async () => {
  await rpc('repo/create', {
    name: 'Ordinary repo',
    repoType: 'git',
    gitUrl: 'git@example.test:ordinary.git',
  })
  const task = await rpc('task/create', { repoId: 1, title: 'Ordinary task' })
  const taskId = Number(task.body.id)
  await target.database.orm
    .update(tasks)
    .set({ agentIds: [2], executorAgentId: 2 })
    .where(eq(tasks.id, taskId))

  await expect(deleteAcceptanceRunAgents(target.database.orm, 1)).rejects.toThrow(
    'Acceptance Agent is referenced outside the run',
  )
  expect(await target.database.orm.select().from(agents).where(eq(agents.id, 2))).toHaveLength(1)
})
