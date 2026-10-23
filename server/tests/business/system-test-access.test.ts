import { createHash, randomBytes } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { buildApp } from '../../src/app-builder.js'
import type { ServerDatabase } from '../../src/db/database.js'
import { authSessions } from '../../src/db/schema.js'
import { createServerDependencies, type ServerDependencies } from '../../src/dependencies.js'
import { toNodeHandler } from '../../src/http-bridge.js'
import { createRouter } from '../../src/router-setup.js'
import { createTestDaemonTransport, setTestDaemonEndpoint } from '../fixtures/daemon-transport.js'
import { humanHeaders, seedHumanSession } from '../fixtures/human-session.js'
import { type OpenTestDatabase, openTestDatabase } from '../fixtures/postgres.js'
import { encryptSeededSecrets } from '../fixtures/secrets.js'

/**
 * systemTest 自检库是 Server 启动时创建的全局隐藏库，没有 owner/成员（system-test-repo.ts）。
 * 它豁免库成员判定覆盖三类入口，各有真实 RPC 用例：
 * - 会话 RPC（allowSystemTest）：tests/daemon-ingress/daemon-ingress.test.ts；
 * - task 读（task/get、task/getEvents）：本文件；
 * - task 写（comment/create、task/setParent 等共用 assertTaskAccess 的入口）：本文件。
 * 否则全新 Server 上的智能体自检发不出评论（task 43944）。同时锁住豁免不外溢到普通库、
 * 也不影响列表隐藏口径。
 */
let root: string
let target: OpenTestDatabase
let db: ServerDatabase
let deps: ServerDependencies
let server: Server
let base: string
let humanToken: string
let superToken: string
const computerToken = '1.AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA'

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), 'system-test-access-'))
  target = await openTestDatabase('system_test_access')
  db = target.database
  await target.client.query(
    `
    INSERT INTO "users" ("id","email","displayName","status","passwordHash","isSuperAdmin","createdAt","updatedAt")
      VALUES (1,'owner@test','Owner','active','x',false,1,1);
    INSERT INTO "computers" ("id","ownerUserId","name","computerToken","createdAt","updatedAt")
      VALUES (1,1,'C','${computerToken}',1,1);
    INSERT INTO "agents" ("id","name","computerId","runtimeType","createdAt","updatedAt")
      VALUES (1,'Agent 1',1,'claude',1,1);
    INSERT INTO "teams" ("id","ownerUserId","name","isSystem","createdAt","updatedAt") VALUES (2,1,'systemtest',true,1,1) ON CONFLICT DO NOTHING;
    INSERT INTO "teams" ("id","ownerUserId","name","createdAt","updatedAt") VALUES (100,999,'normal-team',1,1) ON CONFLICT DO NOTHING;
    INSERT INTO "repos" ("id","name","repoType","gitUrl","teamId","createdAt","updatedAt") VALUES
      (1,'BeeCodeAI 系统测试','systemTest',NULL,2,1,1),
      (2,'Normal repo','git','https://github.com/acme/repo.git',100,1,1);
    INSERT INTO "tasks" ("id","repoId","teamId","title","status","agentIds","executorAgentId","workflowStage","createdAt","updatedAt") VALUES
      (1,1,2,'Self test','open','[1]'::jsonb,1,'developing',1,1),
      (2,2,100,'Normal task','open','[1]'::jsonb,1,'developing',1,1);
    INSERT INTO "sessions" ("id","taskId","agentId","computerId","desiredState","createdAt","updatedAt")
      VALUES (1,1,1,1,'active',1,1);
  `,
  )
  setTestDaemonEndpoint(1, 'http://daemon')
  await target.syncIdentities()
  humanToken = await seedHumanSession(db, 'system-test-human')
  superToken = await seedHumanSession(db, 'system-test-super', { isSuperAdmin: true })
  await encryptSeededSecrets(target.database.orm)
  deps = createServerDependencies(db, {
    daemonTransport: createTestDaemonTransport(db),
    publicUrl: 'https://center.test',
  })
  server = createServer(toNodeHandler(buildApp({ deps, router: createRouter() }), deps))
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('missing address')
  base = `http://127.0.0.1:${address.port}`
})

afterEach(async () => {
  if (server) await new Promise<void>((resolve) => server.close(() => resolve()))
  if (deps) await deps.coordinator.stop()
  await target?.cleanup()
  rmSync(root, { recursive: true, force: true })
})

async function post(headers: Record<string, string>, method: string, params: unknown) {
  const response = await fetch(`${base}/api/${method}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify(params),
  })
  return { status: response.status, body: (await response.json()) as Record<string, unknown> }
}

function agentRpc(method: string, params: unknown) {
  return post(
    {
      authorization: `Computer ${computerToken}`,
      'x-beecodeai-caller-session-id': '1',
    },
    method,
    params,
  )
}

function humanRpc(token: string, method: string, params: unknown = {}) {
  return post(humanHeaders(token), method, params)
}

describe('systemTest repo task access (no owner/member)', () => {
  it('lets the self-test Agent write a comment through the real comment/create RPC', async () => {
    const created = await agentRpc('comment/create', { taskId: 1, content: '收到' })
    expect(created.status).toBe(200)
    expect(
      await target.one<{ content: string; authorType: string }>(
        `SELECT "content","authorType" FROM "taskEvents" WHERE "taskId"=1 AND "type"='comment' ORDER BY "id" DESC LIMIT 1`,
      ),
    ).toEqual({ content: '收到', authorType: 'agent' })
  })

  it('lets the self-test Agent read its task and events', async () => {
    expect((await agentRpc('task/get', { id: 1 })).status).toBe(200)
    // 先由人类写一条评论，验证 Agent 调 task/getEvents 也能拿到作者名
    expect(
      (await humanRpc(humanToken, 'comment/create', { taskId: 1, content: '来自人类' })).status,
    ).toBe(200)
    const events = await agentRpc('task/getEvents', { taskId: 1 })
    expect(events.status).toBe(200)
    const items = events.body.items as Array<{ authorType: string; authorDisplayName: unknown }>
    const humanEvent = items.find((item) => item.authorType === 'user')
    expect(humanEvent).toBeDefined()
    expect(typeof humanEvent?.authorDisplayName).toBe('string')
    for (const item of items) {
      if (item.authorType !== 'user') expect(item.authorDisplayName).toBeNull()
    }
  })

  it('authorDisplayName 只按 human 作者取名，agent/user id 撞号不串名', async () => {
    // user 1 与 agent 1 的 id 相同；给 user 1 建一个会话 token
    const token = randomBytes(32).toString('base64url')
    await db.orm.insert(authSessions).values({
      userId: 1,
      tokenHash: createHash('sha256').update(token, 'utf8').digest(),
      createdAt: Date.now(),
    })
    expect(
      (await humanRpc(token, 'comment/create', { taskId: 1, content: 'human-one' })).status,
    ).toBe(200)
    expect((await agentRpc('comment/create', { taskId: 1, content: 'agent-one' })).status).toBe(200)

    const events = (await agentRpc('task/getEvents', { taskId: 1 })).body.items as Array<{
      content?: string
      authorId: number
      authorType: string
      authorDisplayName: unknown
    }>
    const humanEvent = events.find((event) => event.content === 'human-one')
    const agentEvent = events.find((event) => event.content === 'agent-one')
    expect(humanEvent).toMatchObject({
      authorId: 1,
      authorType: 'user',
      authorDisplayName: 'Owner',
    })
    expect(agentEvent).toMatchObject({ authorId: 1, authorType: 'agent', authorDisplayName: null })
  })

  it('opens the other entry that shares the same task write gate (task/setParent)', async () => {
    // workflow 与 App 事件长连接也调用同一个 assertTaskAccess；setParent 是同一写门的独立入口。
    expect((await agentRpc('task/setParent', { id: 1, parentTaskId: null })).status).toBe(200)
  })

  it('extends the same exemption to a normal signed-in human', async () => {
    expect((await humanRpc(humanToken, 'task/get', { id: 1 })).status).toBe(200)
    expect((await humanRpc(humanToken, 'task/getEvents', { taskId: 1 })).status).toBe(200)
    expect(
      (await humanRpc(humanToken, 'comment/create', { taskId: 1, content: '收到' })).status,
    ).toBe(200)
  })

  it('does not leak the exemption to a normal repo with no owner/member', async () => {
    expect((await agentRpc('comment/create', { taskId: 2, content: 'x' })).status).toBe(403)
    expect((await agentRpc('task/getEvents', { taskId: 2 })).status).toBe(403)
    expect((await agentRpc('task/get', { id: 2 })).status).toBe(403)
    expect((await humanRpc(humanToken, 'task/getEvents', { taskId: 2 })).status).toBe(403)
  })

  it('keeps the systemTest repo and its tasks hidden from lists', async () => {
    const repoIds = (
      (await humanRpc(superToken, 'repo/list')).body.items as Array<{ id: number }>
    ).map((row) => Number(row.id))
    expect(repoIds).toContain(2)
    expect(repoIds).not.toContain(1)

    const taskIds = (
      (await humanRpc(superToken, 'task/list', { limit: 50 })).body.items as Array<{ id: number }>
    ).map((row) => Number(row.id))
    expect(taskIds).toContain(2)
    expect(taskIds).not.toContain(1)
  })

  it('still treats a soft-deleted systemTest repo as missing', async () => {
    await target.client.query('UPDATE "repos" SET "deletedAt"=1 WHERE "id"=1')
    expect((await agentRpc('comment/create', { taskId: 1, content: '收到' })).status).toBe(404)
    expect((await agentRpc('task/get', { id: 1 })).status).toBe(404)
    expect((await agentRpc('task/getEvents', { taskId: 1 })).status).toBe(404)
  })
})
