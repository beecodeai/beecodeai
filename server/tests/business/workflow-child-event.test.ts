import { mkdtempSync, rmSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { buildApp } from '../../src/app-builder.js'
import { createServerDependencies, type ServerDependencies } from '../../src/dependencies.js'
import { toNodeHandler } from '../../src/http-bridge.js'
import { createRouter } from '../../src/router-setup.js'
import { createTestDaemonTransport, setTestDaemonEndpoint } from '../fixtures/daemon-transport.js'
import { humanHeaders, seedHumanSession } from '../fixtures/human-session.js'
import { type OpenTestDatabase, openTestDatabase } from '../fixtures/postgres.js'
import { encryptSeededSecrets } from '../fixtures/secrets.js'

let root: string
let server: Server
let base: string
let target: OpenTestDatabase
let deps: ServerDependencies
let humanToken: string
const computerToken = '1.AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA'

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), 'workflow-child-event-'))
  target = await openTestDatabase('workflow_child_event')
  humanToken = await seedHumanSession(target.database, 'workflow-child-event')
  await target.client.query(
    'INSERT INTO "computers" ("id","ownerUserId","name","computerToken","createdAt","updatedAt") VALUES (1,1,$$C$$,$1,1,1)',
    [computerToken],
  )
  setTestDaemonEndpoint(1, 'http://127.0.0.1:1')
  await encryptSeededSecrets(target.database.orm)
  await target.client.query(
    'INSERT INTO "agents" ("id","name","computerId","runtimeType","createdAt","updatedAt") VALUES (1,$$Agent 1$$,1,$$claude$$,1,1)',
  )
  await target.client.query(
    'INSERT INTO "repos" ("id","name","repoType","gitUrl","ownerUserId","createdAt","updatedAt") VALUES (1,$$Repo 1$$,$$git$$,$$https://github.com/acme/repo.git$$,1,1,1)',
  )
  await target.client.query(
    'INSERT INTO "tasks" ("id","repoId","title","status","parentTaskId","agentIds","executorAgentId","reviewerAgentId","workflowStage","privilegedMode","ownerUserId","createdAt","updatedAt") VALUES (1,1,$$Parent$$,$$open$$,NULL,$$[1]$$::jsonb,1,1,$$developing$$,false,1,1,1), (2,1,$$Child$$,$$open$$,1,$$[]$$::jsonb,NULL,NULL,$$discussing$$,false,1,1,1), (3,1,$$Top$$,$$open$$,NULL,$$[]$$::jsonb,NULL,NULL,$$discussing$$,false,1,1,1)',
  )
  await target.client.query(
    'INSERT INTO "sessions" ("id","taskId","agentId","computerId","desiredState","createdAt","updatedAt") VALUES (1,1,1,1,$$ended$$,1,1)',
  )
  await target.syncIdentities()
  deps = createServerDependencies(target.database, {
    daemonTransport: createTestDaemonTransport(target.database),
    publicUrl: 'https://center.example.test',
    attachmentDir: join(root, 'attachments'),
  })
  const app = buildApp({ deps, router: createRouter() })
  server = createServer(toNodeHandler(app, deps))
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('missing address')
  base = `http://127.0.0.1:${address.port}`
})

afterEach(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()))
  await deps.coordinator.stop()
  await target.cleanup()
  rmSync(root, { recursive: true, force: true })
  vi.restoreAllMocks()
})

async function rpc(method: string, params: unknown) {
  const response = await fetch(`${base}/api/${method}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...humanHeaders(humanToken) },
    body: JSON.stringify(params),
  })
  return { response, body: (await response.json()) as Record<string, unknown> }
}

async function agentRpc(method: string, params: unknown) {
  const response = await fetch(`${base}/api/${method}`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      authorization: `Computer ${computerToken}`,
      'x-beecodeai-caller-session-id': '1',
    },
    body: JSON.stringify(params),
  })
  return { response, body: (await response.json()) as Record<string, unknown> }
}

async function countChildEvents(taskId: number): Promise<number> {
  const row = await target.one(
    'SELECT count(*)::int AS n FROM "taskEvents" WHERE "taskId"=' +
      taskId +
      ' AND "type"=$$child_event$$',
  )
  return Number(row.n)
}

describe('child_event on parent task', () => {
  it('writes child_event with the source event link and wakes the parent executor session', async () => {
    const wakeSpy = vi.spyOn(deps.coordinator, 'wakeTask')
    const result = await rpc('comment/create', {
      taskId: 2,
      content: '同意实施',
      workflowAction: 'confirm',
    })
    expect(result.response.ok).toBe(true)

    const childEvent = await target.one(
      'SELECT "id" FROM "taskEvents" WHERE "taskId"=2 AND "type"=$$workflow_action$$ ORDER BY "id" DESC LIMIT 1',
    )
    const row = await target.one(
      'SELECT "type","taskId","authorType","authorId","authorTaskId","relatedTaskId","workflowAction","oldStage","newStage","content" FROM "taskEvents" WHERE "taskId"=1 AND "type"=$$child_event$$ ORDER BY "id" DESC LIMIT 1',
    )
    expect(row.type).toBe('child_event')
    expect(row.taskId).toBe(1)
    expect(row.authorType).toBe('system')
    expect(row.authorId).toBeNull()
    expect(row.authorTaskId).toBeNull()
    expect(row.relatedTaskId).toBe(2)
    expect(row.workflowAction).toBe('confirm')
    expect(row.oldStage).toBe('discussing')
    expect(row.newStage).toBe('developing')
    expect(row.content).toBe(
      `[子任务「Child」批准实施：讨论 → 实施](mention://taskevent/2/${childEvent.id})`,
    )

    const parent = await target.one('SELECT "workflowStage","relatedIds" FROM "tasks" WHERE "id"=1')
    expect(parent.workflowStage).toBe('developing')
    expect(parent.relatedIds).toEqual([])

    const session = await target.one('SELECT "desiredState" FROM "sessions" WHERE "id"=1')
    expect(session.desiredState).toBe('active')

    expect(wakeSpy).toHaveBeenCalledWith(1)
  })

  it('does not write child_event when the parent executor performs the child action', async () => {
    await target.client.query('UPDATE "tasks" SET "privilegedMode"=true WHERE "id"=1')
    const before = await countChildEvents(1)
    const result = await agentRpc('comment/create', {
      taskId: 2,
      content: '代行批准',
      attachmentRefs: [],
      workflowAction: 'confirm',
    })
    expect(result.response.ok).toBe(true)
    expect(await countChildEvents(1)).toBe(before)
  })

  it('does not write child_event for privileged toggle actions', async () => {
    const before = await countChildEvents(1)
    const result = await rpc('comment/create', {
      taskId: 2,
      content: '开启特权',
      workflowAction: 'enter-privileged',
    })
    expect(result.response.ok).toBe(true)
    expect(await countChildEvents(1)).toBe(before)
    expect(
      (await target.one('SELECT "privilegedMode" FROM "tasks" WHERE "id"=2')).privilegedMode,
    ).toBe(true)
  })

  it('does not write child_event for a task without a parent', async () => {
    const result = await rpc('comment/create', {
      taskId: 3,
      content: '顶级任务',
      workflowAction: 'confirm',
    })
    expect(result.response.ok).toBe(true)
    const row = await target.one(
      'SELECT count(*)::int AS n FROM "taskEvents" WHERE "type"=$$child_event$$',
    )
    expect(Number(row.n)).toBe(0)
  })

  it('keeps the parent auto-follow-up enabled when a child reaches done', async () => {
    await target.client.query(
      'UPDATE "tasks" SET "autoFollowUpEnabled"=true,"autoFollowUpLastActivityAt"=1 WHERE "id"=1',
    )
    const result = await rpc('comment/create', {
      taskId: 2,
      content: '结束子任务',
      workflowAction: 'end',
    })
    expect(result.response.ok).toBe(true)
    expect(await target.one('SELECT "workflowStage" FROM "tasks" WHERE "id"=2')).toEqual({
      workflowStage: 'done',
    })
    // child_event 写入父任务流，但子任务 done 不得关掉父任务的自动跟进。
    expect(await countChildEvents(1)).toBe(1)
    expect(await target.one('SELECT "autoFollowUpEnabled" FROM "tasks" WHERE "id"=1')).toEqual({
      autoFollowUpEnabled: true,
    })
  })
})
