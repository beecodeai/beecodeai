import { mkdtempSync, rmSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { buildApp } from '../../src/app-builder.js'
import { computerTokenHash } from '../../src/computer-token.js'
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
/** 创建人 A：任务 1 / 3 的 createdByUserId。 */
let creatorToken: string
let creatorId: number
/** 普通成员 B：不是任务 1 的创建人；任务 2 的创建人；任务 3 的负责人。 */
let otherToken: string
let otherId: number
const computerToken = '1.AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA'

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), 'task-owner-access-'))
  target = await openTestDatabase('task_owner_access')
  creatorToken = await seedHumanSession(target.database, 'owner-access-creator')
  creatorId = Number((await target.one('SELECT "id" FROM "users" ORDER BY "id" LIMIT 1')).id)
  otherToken = await seedHumanSession(target.database, 'owner-access-other')
  otherId = Number((await target.one('SELECT max("id")::int AS id FROM "users"')).id)
  await target.client.query(
    'INSERT INTO "computers" ("id","ownerUserId","name","tokenHash","createdAt","updatedAt") VALUES (1,$1,$$C$$,$2,1,1)',
    [creatorId, computerTokenHash(computerToken)],
  )
  setTestDaemonEndpoint(1, 'http://127.0.0.1:1')
  await encryptSeededSecrets(target.database.orm)
  await target.client.query(
    'INSERT INTO "agents" ("id","name","computerId","runtimeType","createdAt","updatedAt") VALUES (1,$$Agent 1$$,1,$$claude$$,1,1)',
  )
  await target.client.query(
    'INSERT INTO "repos" ("id","name","repoType","gitUrl","createdAt","updatedAt") VALUES (1,$$Repo 1$$,$$git$$,$$https://github.com/acme/repo.git$$,1,1)',
  )
  // 任务 1：没有负责人，创建人是 A；任务 2：没有负责人，创建人是 B；任务 3：负责人是 B，创建人是 A。
  await target.client.query(
    `INSERT INTO "tasks" ("id","repoId","title","status","agentIds","executorAgentId","reviewerAgentId","workflowStage","privilegedMode","ownerUserId","createdByUserId","createdAt","updatedAt") VALUES
      (1,1,$$No Owner A$$,$$open$$,$$[]$$::jsonb,NULL,NULL,$$discussing$$,false,NULL,$1,1,1),
      (2,1,$$No Owner B$$,$$open$$,$$[]$$::jsonb,NULL,NULL,$$discussing$$,false,NULL,$2,1,1),
      (3,1,$$Owned By B$$,$$open$$,$$[]$$::jsonb,NULL,NULL,$$discussing$$,false,$2,$1,1,1)`,
    [creatorId, otherId],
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
  base = 'http://127.0.0.1:' + address.port
  const added = await rpcAs(creatorToken, 'team/addMember', { teamId: 1, userId: otherId })
  if (!added.response.ok) throw new Error('failed to seed team member: ' + added.response.status)
})

afterEach(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()))
  await deps.coordinator.stop()
  await target.cleanup()
  rmSync(root, { recursive: true, force: true })
  vi.restoreAllMocks()
})

async function rpcAs(token: string, method: string, params: unknown) {
  const response = await fetch(base + '/api/' + method, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...humanHeaders(token) },
    body: JSON.stringify(params),
  })
  return { response, body: (await response.json()) as Record<string, unknown> }
}

async function ownerOf(taskId: number): Promise<number | null> {
  const row = await target.one('SELECT "ownerUserId" FROM "tasks" WHERE "id"=$1', [taskId])
  return row.ownerUserId === null ? null : Number(row.ownerUserId)
}

async function stageOf(taskId: number): Promise<string> {
  const row = await target.one('SELECT "workflowStage" FROM "tasks" WHERE "id"=$1', [taskId])
  return String(row.workflowStage)
}

describe('负责人动作的写前兜底', () => {
  it('没有负责人时，创建人 confirm 直接放行并成为负责人', async () => {
    const result = await rpcAs(creatorToken, 'comment/create', {
      taskId: 1,
      content: '',
      workflowAction: 'confirm',
    })

    expect(result.response.status).toBe(200)
    expect(await ownerOf(1)).toBe(creatorId)
    expect(await stageOf(1)).toBe('developing')
  })

  it('没有负责人时，非创建人 confirm 被拒，任务仍无负责人', async () => {
    const result = await rpcAs(otherToken, 'comment/create', {
      taskId: 1,
      content: '',
      workflowAction: 'confirm',
    })

    expect(result.response.status).toBe(403)
    expect(result.body.message).toBe('批准实施只能由任务负责人发起')
    expect(await ownerOf(1)).toBeNull()
    expect(await stageOf(1)).toBe('discussing')
  })

  it('已有负责人时不被创建人覆盖', async () => {
    const result = await rpcAs(creatorToken, 'comment/create', {
      taskId: 3,
      content: '',
      workflowAction: 'confirm',
    })

    expect(result.response.status).toBe(403)
    expect(result.body.message).toBe('批准实施只能由任务负责人发起')
    expect(await ownerOf(3)).toBe(otherId)
    expect(await stageOf(3)).toBe('discussing')
  })

  it('没有负责人时，创建人 end 也放行并补负责人', async () => {
    const result = await rpcAs(creatorToken, 'comment/create', {
      taskId: 1,
      content: '',
      workflowAction: 'end',
    })

    expect(result.response.status).toBe(200)
    expect(await ownerOf(1)).toBe(creatorId)
    expect(await stageOf(1)).toBe('done')
  })
})

describe('自动跟进只许关不许开', () => {
  it('创建人开启：放行并把创建人补为负责人', async () => {
    const result = await rpcAs(creatorToken, 'task/setAutoFollowUp', { id: 1, enabled: true })

    expect(result.response.status).toBe(200)
    expect(result.body.autoFollowUpEnabled).toBe(true)
    expect(await ownerOf(1)).toBe(creatorId)
  })

  it('非创建人开启：403，且不写负责人', async () => {
    const result = await rpcAs(otherToken, 'task/setAutoFollowUp', { id: 1, enabled: true })

    expect(result.response.status).toBe(403)
    expect(result.body.message).toBe('开启自动跟进只能由任务负责人发起')
    expect(await ownerOf(1)).toBeNull()
  })

  it('非创建人关闭：放行', async () => {
    const result = await rpcAs(otherToken, 'task/setAutoFollowUp', { id: 1, enabled: false })

    expect(result.response.status).toBe(200)
    expect(await ownerOf(1)).toBeNull()
  })
})
