import { mkdtempSync, rmSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { buildApp } from '../../src/app-builder.js'
import { computerTokenHash } from '../../src/computer-token.js'
import type { ServerDatabase } from '../../src/db/database.js'
import { createServerDependencies, type ServerDependencies } from '../../src/dependencies.js'
import { toNodeHandler } from '../../src/http-bridge.js'
import { createRouter } from '../../src/router-setup.js'
import { createTestDaemonTransport, setTestDaemonEndpoint } from '../fixtures/daemon-transport.js'
import { humanHeaders, seedHumanSession } from '../fixtures/human-session.js'
import { type OpenTestDatabase, openTestDatabase } from '../fixtures/postgres.js'
import { encryptSeededSecrets } from '../fixtures/secrets.js'

let root: string
let base: string
let db: ServerDatabase
let api: Server
let deps: ServerDependencies
let target: OpenTestDatabase
let humanToken: string

const computerToken = '1.AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA'

// 锚点事件：100=无 @、101=只 @B(agent 2)、102=@A 与 @B、103=agent 作者、200=别的任务。
beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), 'task-create-anchor-'))
  target = await openTestDatabase('task_create_anchor')
  db = target.database
  await target.client.query(
    'INSERT INTO "users" ("id","account","displayName","status","passwordHash","isSuperAdmin","createdAt","updatedAt") VALUES (1,$$owner@test$$,$$Owner$$,$$active$$,$$x$$,false,1,1)',
  )
  await target.client.query(
    'INSERT INTO "computers" ("id","ownerUserId","name","tokenHash","createdAt","updatedAt") VALUES (1,1,$$C$$,$1,1,1)',
    [computerTokenHash(computerToken)],
  )
  setTestDaemonEndpoint(1, 'http://127.0.0.1:1')
  await target.client.query(
    `INSERT INTO "agents" ("id","name","computerId","runtimeType","createdAt","updatedAt") VALUES (1,$$A$$,1,$$claude$$,1,1),(2,$$B$$,1,$$claude$$,1,1),(3,$$D$$,1,$$claude$$,1,1)`,
  )
  await target.client.query(
    `INSERT INTO "repos" ("id","name","repoType","gitUrl","createdAt","updatedAt") VALUES (1,$$Repo$$,$$git$$,$$https://github.com/acme/repo.git$$,1,1)`,
  )
  await target.client.query(
    `INSERT INTO "tasks" ("id","repoId","title","status","parentTaskId","agentIds","executorAgentId","reviewerAgentId","workflowStage","privilegedMode","createdAt","updatedAt") VALUES (1,1,$$Source$$,$$open$$,NULL,$$[1,2]$$::jsonb,1,2,$$discussing$$,false,1,1),(2,1,$$Other$$,$$open$$,NULL,$$[2]$$::jsonb,2,2,$$discussing$$,false,1,1)`,
  )
  await target.client.query(
    `INSERT INTO "sessions" ("id","taskId","agentId","computerId","desiredState","createdAt","updatedAt") VALUES (1,1,1,1,$$active$$,1,1),(2,1,2,1,$$active$$,1,1),(3,2,2,1,$$active$$,1,1)`,
  )
  await target.client.query(
    `INSERT INTO "taskEvents" ("id","taskId","type","authorId","authorType","createdAt","content") VALUES
      (100,1,'comment',1,'user',1,'开个后续任务'),
      (101,1,'comment',1,'user',1,'[@B](mention://agent/2) 你来开'),
      (102,1,'comment',1,'user',1,'[@A](mention://agent/1) [@B](mention://agent/2) 都看看'),
      (103,1,'comment',3,'agent',1,'来自 Agent 的事件'),
      (200,2,'comment',1,'user',1,'别的任务的事件')`,
  )
  await encryptSeededSecrets(target.database.orm)
  await target.syncIdentities()
  humanToken = await seedHumanSession(target.database, 'anchor', { isSuperAdmin: true })
  deps = createServerDependencies(db, {
    daemonTransport: createTestDaemonTransport(db),
    publicUrl: 'https://center.test',
  })
  api = createServer(toNodeHandler(buildApp({ deps, router: createRouter() }), deps))
  await new Promise<void>((resolve) => api.listen(0, '127.0.0.1', resolve))
  const address = api.address()
  if (!address || typeof address === 'string') throw new Error('missing api address')
  base = `http://127.0.0.1:${address.port}`
})

afterEach(async () => {
  await new Promise<void>((resolve) => api.close(() => resolve()))
  await deps.coordinator.stop()
  await target.cleanup()
  rmSync(root, { recursive: true, force: true })
})

async function agentCreate(params: Record<string, unknown>, sessionId = 1) {
  const response = await fetch(`${base}/api/task/create`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      authorization: `Computer ${computerToken}`,
      'x-beecodeai-caller-session-id': String(sessionId),
    },
    body: JSON.stringify(params),
  })
  return { response, body: (await response.json()) as Record<string, unknown> }
}

async function humanCreate(params: Record<string, unknown>) {
  const response = await fetch(`${base}/api/task/create`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...humanHeaders(humanToken) },
    body: JSON.stringify(params),
  })
  return { response, body: (await response.json()) as Record<string, unknown> }
}

async function taskRow(id: number) {
  return target.one<{
    sourceEventId: number | null
    executorAgentId: number | null
    agentIds: number[]
  }>('SELECT "sourceEventId","executorAgentId","agentIds" FROM "tasks" WHERE "id"=$1', [id])
}

describe('task create anchor', () => {
  it('requires a source event for agent creates', async () => {
    const { response, body } = await agentCreate({ repoId: 1, title: 'No anchor' })
    expect(response.status).toBe(400)
    expect(body.code).toBe('InvalidParams')
  })

  it('rejects a missing or foreign source event', async () => {
    const missing = await agentCreate({ repoId: 1, title: 'Missing', sourceEventId: 999 })
    expect(missing.response.status).toBe(400)
    expect(missing.body.code).toBe('TASK_SOURCE_EVENT_INVALID')

    const foreign = await agentCreate({ repoId: 1, title: 'Foreign', sourceEventId: 200 })
    expect(foreign.response.status).toBe(400)
    expect(foreign.body.code).toBe('TASK_SOURCE_EVENT_INVALID')
  })

  it('defaults to the active executor when the event has no @', async () => {
    const reviewer = await agentCreate({ repoId: 1, title: 'By reviewer', sourceEventId: 100 }, 2)
    expect(reviewer.response.status).toBe(403)
    expect(reviewer.body.code).toBe('TASK_CREATE_NOT_ALLOWED')
    // 说清两件事：你不是创建人；创建人也收到了同一条事件，不用你催或指挥。
    expect(reviewer.body.message).toBe(
      '你不是该锚定事件指定的 Agent，不能创建任务。该 Agent 同样收到了这条事件，你不需要做什么。',
    )

    const executor = await agentCreate({ repoId: 1, title: 'By executor', sourceEventId: 100 }, 1)
    expect(executor.response.status).toBe(200)
    expect(executor.body.sourceEventId).toBe(100)
    expect(await taskRow(Number(executor.body.id))).toEqual({
      sourceEventId: 100,
      executorAgentId: null,
      agentIds: [],
    })
  })

  it('lets only the @-mentioned agents create', async () => {
    const reviewerEvent = await agentCreate({ repoId: 1, title: 'R', sourceEventId: 101 }, 2)
    expect(reviewerEvent.response.status).toBe(200)

    const executorOnReviewerEvent = await agentCreate(
      { repoId: 1, title: 'E', sourceEventId: 101 },
      1,
    )
    expect(executorOnReviewerEvent.response.status).toBe(403)
    expect(executorOnReviewerEvent.body.code).toBe('TASK_CREATE_NOT_ALLOWED')

    const bothA = await agentCreate({ repoId: 1, title: 'Both A', sourceEventId: 102 }, 1)
    const bothB = await agentCreate({ repoId: 1, title: 'Both B', sourceEventId: 102 }, 2)
    expect(bothA.response.status).toBe(200)
    expect(bothB.response.status).toBe(200)
  })

  it('does not deduplicate repeated creates', async () => {
    const first = await agentCreate({ repoId: 1, title: 'Same', sourceEventId: 100 }, 1)
    const second = await agentCreate({ repoId: 1, title: 'Same', sourceEventId: 100 }, 1)
    expect(first.response.status).toBe(200)
    expect(second.response.status).toBe(200)
    expect(first.body.id).not.toBe(second.body.id)
    expect(
      await target.one<{ n: number }>(
        `SELECT count(*)::int AS n FROM "tasks" WHERE "title"='Same' AND "repoId"=1`,
      ),
    ).toEqual({ n: 2 })
  })

  it('keeps human creates anchor-free', async () => {
    const created = await humanCreate({ repoId: 1, title: 'Human task' })
    expect(created.response.status).toBe(200)
    expect(await taskRow(Number(created.body.id))).toEqual({
      sourceEventId: null,
      executorAgentId: null,
      agentIds: [],
    })
  })
})
