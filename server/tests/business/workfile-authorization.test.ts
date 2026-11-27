import { mkdtempSync, rmSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { buildApp } from '../../src/app-builder.js'
import { computerTokenHash } from '../../src/computer-token.js'
import { createServerDependencies, type ServerDependencies } from '../../src/dependencies.js'
import { toNodeHandler } from '../../src/http-bridge.js'
import { createRouter } from '../../src/router-setup.js'
import { createTestDaemonTransport, setTestDaemonEndpoint } from '../fixtures/daemon-transport.js'
import { humanHeaders, seedHumanSession } from '../fixtures/human-session.js'
import { type OpenTestDatabase, openTestDatabase } from '../fixtures/postgres.js'
import { encryptSeededSecrets } from '../fixtures/secrets.js'

/**
 * workfile/create 调用方授权（P1-2）：走真实 HTTP + createRouter，覆盖 Router 单一执行点。
 * - 反向：非归属方传他人 sessionId 被拒，且不发起 daemon 调用、不写 workfiles；
 * - 反向：跨电脑 Agent 被拒；
 * - 正向：归属 Human / 本机 Agent 正常创建。
 * 用真实 daemon 传输替身 + fake daemon HTTP server 记录调用次数，不 mock daemonClient。
 */
let root: string
let target: OpenTestDatabase
let deps: ServerDependencies
let api: Server
let daemon: Server
let base: string
let tokenA: string
let tokenB: string
let userA: number
let computerA: { id: number; token: string }
let computerB: { id: number; token: string }
let agentA: number
let sessionA: number
let sessionB: number
let taskA: number
let daemonRequests: string[]

const DAEMON_VALIDATE = '/api/daemon/workfile/validate'

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), 'workfile-authz-'))
  target = await openTestDatabase('workfile_authz')
  tokenA = await seedHumanSession(target.database, 'wf-owner')
  tokenB = await seedHumanSession(target.database, 'wf-other')
  const users = await target.query<{ id: number }>('SELECT "id" FROM "users" ORDER BY "id"')
  userA = Number(users[0]!.id)

  computerA = await insertComputer(userA, 1)
  computerB = await insertComputer(userA, 2)
  agentA = await insertAgent(computerA.id, 'Workfile agent')
  const repoId = await insertRepo(userA)
  taskA = await insertTask(repoId, agentA, 'Workfile task A')
  const taskB = await insertTask(repoId, agentA, 'Workfile task B')
  sessionA = await insertSession(computerA.id, taskA, agentA)
  sessionB = await insertSession(computerB.id, taskB, agentA)
  await encryptSeededSecrets(target.database.orm)

  daemonRequests = []
  daemon = createServer((req, res) => {
    daemonRequests.push(req.url ?? '')
    req.resume()
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ canonicalPath: '/work/task/report.md', filename: 'report.md' }))
  })
  await new Promise<void>((resolve) => daemon.listen(0, '127.0.0.1', resolve))
  const daemonAddress = daemon.address()
  if (!daemonAddress || typeof daemonAddress === 'string') throw new Error('missing daemon address')
  const daemonBase = `http://127.0.0.1:${daemonAddress.port}`
  setTestDaemonEndpoint(computerA.id, daemonBase)
  setTestDaemonEndpoint(computerB.id, daemonBase)

  deps = createServerDependencies(target.database, {
    daemonTransport: createTestDaemonTransport(target.database),
    publicUrl: 'https://center.example.test',
    daemonTimeoutMs: 2_000,
  })
  const app = buildApp({ deps, router: createRouter() })
  api = createServer(toNodeHandler(app, deps))
  await new Promise<void>((resolve) => api.listen(0, '127.0.0.1', resolve))
  const apiAddress = api.address()
  if (!apiAddress || typeof apiAddress === 'string') throw new Error('missing api address')
  base = `http://127.0.0.1:${apiAddress.port}`
})

afterEach(async () => {
  await new Promise<void>((resolve) => api.close(() => resolve()))
  await new Promise<void>((resolve) => daemon.close(() => resolve()))
  await target.cleanup()
  rmSync(root, { recursive: true, force: true })
})

async function rpc(token: string, method: string, params: unknown) {
  const response = await fetch(`${base}/api/${method}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...humanHeaders(token) },
    body: JSON.stringify(params),
  })
  return { status: response.status, body: (await response.json()) as Record<string, unknown> }
}

async function agentRpc(
  computer: { token: string },
  callerSessionId: number,
  method: string,
  params: unknown,
) {
  const response = await fetch(`${base}/api/${method}`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      authorization: `Computer ${computer.token}`,
      'x-beecodeai-caller-session-id': String(callerSessionId),
    },
    body: JSON.stringify(params),
  })
  return { status: response.status, body: (await response.json()) as Record<string, unknown> }
}

async function workfileCount(): Promise<number> {
  const row = await target.one<{ n: number }>('SELECT count(*)::int AS n FROM "workfiles"')
  return Number(row?.n ?? 0)
}

async function insertComputer(ownerUserId: number, byte: number) {
  const row = await target.one<{ id: number }>(
    'INSERT INTO "computers" ("ownerUserId","name","createdAt","updatedAt") VALUES ($1,$2,1,1) RETURNING "id"',
    [ownerUserId, `Workfile computer ${byte}`],
  )
  const id = Number(row!.id)
  const token = `${id}.${Buffer.alloc(32, byte).toString('base64url')}`
  await target.client.query('UPDATE "computers" SET "tokenHash"=$1 WHERE "id"=$2', [
    computerTokenHash(token),
    id,
  ])
  return { id, token }
}

async function insertAgent(computerId: number, name: string) {
  const row = await target.one<{ id: number }>(
    `INSERT INTO "agents" ("name","computerId","runtimeType","createdAt","updatedAt") VALUES ($1,$2,'claude',1,1) RETURNING "id"`,
    [name, computerId],
  )
  return Number(row!.id)
}

async function insertRepo(ownerUserId: number) {
  const row = await target.one<{ id: number }>(
    `INSERT INTO "repos" ("name","repoType","gitUrl","teamId","createdAt","updatedAt") VALUES ($1,'git',$2,(SELECT "id" FROM "teams" WHERE "ownerUserId"=$3 AND "name" LIKE 'personal-%' ORDER BY "id" LIMIT 1),1,1) RETURNING "id"`,
    ['Workfile repo', 'https://github.com/acme/workfile.git', ownerUserId],
  )
  return Number(row!.id)
}

async function insertTask(repoId: number, agentId: number, title: string) {
  const row = await target.one<{ id: number }>(
    `INSERT INTO "tasks" ("repoId","title","status","agentIds","executorAgentId","workflowStage","createdAt","updatedAt") VALUES ($1,$2,'open',$3::jsonb,$4,'developing',1,1) RETURNING "id"`,
    [repoId, title, JSON.stringify([agentId]), agentId],
  )
  return Number(row!.id)
}

async function insertSession(computerId: number, taskId: number, agentId: number) {
  const row = await target.one<{ id: number }>(
    `INSERT INTO "sessions" ("taskId","agentId","computerId","desiredState","desiredReason","createdAt","updatedAt") VALUES ($1,$2,$3,'active','test',1,1) RETURNING "id"`,
    [taskId, agentId, computerId],
  )
  return Number(row!.id)
}

describe('workfile/get computer metadata', () => {
  async function createWorkfile(): Promise<string> {
    const created = await rpc(tokenA, 'workfile/create', {
      sessionId: sessionA,
      candidatePath: '/work/task/report.md',
    })
    expect(created.status).toBe(200)
    return String(created.body.workfileRef)
  }

  it('returns the resource view plus canonicalPath to the owning computer without reading the file', async () => {
    const ref = await createWorkfile()
    const result = await agentRpc(computerA, sessionA, 'workfile/get', { ref })
    expect(result.status).toBe(200)
    expect(result.body).toMatchObject({
      computerId: computerA.id,
      sourceTaskId: taskA,
      sourceAgentId: agentA,
      filename: 'report.md',
      extension: 'md',
      workfileRef: ref,
      mediaType: 'text/markdown; charset=utf-8',
      canonicalPath: '/work/task/report.md',
    })
    // 只发生过创建时的 validate：元数据查询不读文件。
    expect(daemonRequests).toEqual([DAEMON_VALIDATE])
  })

  it('hides canonicalPath from another computer of the same owner', async () => {
    const ref = await createWorkfile()
    const result = await agentRpc(computerB, sessionB, 'workfile/get', { ref })
    expect(result.status).toBe(200)
    expect(result.body.workfileRef).toBe(ref)
    expect(result.body).not.toHaveProperty('canonicalPath')
    expect(daemonRequests).toEqual([DAEMON_VALIDATE])
  })

  it('rejects a Human credential because the method is computer-only', async () => {
    const ref = await createWorkfile()
    const result = await rpc(tokenA, 'workfile/get', { ref })
    expect(result.status).toBe(401)
    expect(result.body.code).toBe('CredentialAudienceMismatch')
  })

  it('rejects a reference that does not match the stored metadata', async () => {
    const ref = await createWorkfile()
    const mismatched = ref.replace(/\.md$/, '.txt')
    const result = await agentRpc(computerA, sessionA, 'workfile/get', { ref: mismatched })
    expect(result.status).toBe(409)
    expect(result.body.code).toBe('WorkfileReferenceMismatch')
  })

  it('reports WorkfileUnavailable when the source task is closed', async () => {
    const ref = await createWorkfile()
    await target.client.query('UPDATE "tasks" SET "status"=\'closed\' WHERE "id"=$1', [taskA])
    const result = await agentRpc(computerA, sessionA, 'workfile/get', { ref })
    expect(result.status).toBe(404)
    expect(result.body).toMatchObject({
      code: 'WorkfileUnavailable',
      message: '任务已关闭，工作区文件已失效',
    })
  })
})

describe('workfile/create caller authorization', () => {
  it('rejects a non-owner human without calling the daemon or writing a row', async () => {
    const result = await rpc(tokenB, 'workfile/create', {
      sessionId: sessionA,
      candidatePath: '/work/task/report.md',
    })
    expect(result.status).toBe(403)
    expect(result.body.code).toBe('PermissionDenied')
    expect(daemonRequests).toEqual([])
    expect(await workfileCount()).toBe(0)
  })

  it('returns 404 for an unknown session without calling the daemon', async () => {
    const result = await rpc(tokenA, 'workfile/create', {
      sessionId: 999999,
      candidatePath: '/work/task/report.md',
    })
    expect(result.status).toBe(404)
    expect(result.body.code).toBe('SessionNotFound')
    expect(daemonRequests).toEqual([])
    expect(await workfileCount()).toBe(0)
  })

  it('rejects an agent targeting a same-repo session on another computer', async () => {
    const result = await agentRpc(computerA, sessionA, 'workfile/create', {
      sessionId: sessionB,
      candidatePath: '/work/task/report.md',
    })
    expect(result.status).toBe(403)
    expect(result.body.code).toBe('ComputerIdentityMismatch')
    expect(daemonRequests).toEqual([])
    expect(await workfileCount()).toBe(0)
  })

  it('lets the session owner create a workfile', async () => {
    const result = await rpc(tokenA, 'workfile/create', {
      sessionId: sessionA,
      candidatePath: '/work/task/report.md',
    })
    expect(result.status).toBe(200)
    expect(result.body).toMatchObject({
      computerId: computerA.id,
      sourceTaskId: taskA,
      sourceAgentId: agentA,
      filename: 'report.md',
      extension: 'md',
    })
    expect(result.body).not.toHaveProperty('canonicalPath')
    expect(result.body.workfileRef).toMatch(
      new RegExp(`^mention://workfile/${computerA.id}/\\d+\\.md$`),
    )
    expect(daemonRequests).toEqual([DAEMON_VALIDATE])
    const row = await target.one<{ canonicalPath: string }>(
      'SELECT "canonicalPath" FROM "workfiles"',
    )
    expect(row?.canonicalPath).toBe('/work/task/report.md')
    expect(await workfileCount()).toBe(1)
  })

  it('lets an agent create a workfile for its own computer session', async () => {
    const result = await agentRpc(computerA, sessionA, 'workfile/create', {
      sessionId: sessionA,
      candidatePath: '/work/task/report.md',
    })
    expect(result.status).toBe(200)
    expect(result.body).toMatchObject({
      computerId: computerA.id,
      sourceTaskId: taskA,
      sourceAgentId: agentA,
    })
    expect(daemonRequests).toEqual([DAEMON_VALIDATE])
    expect(await workfileCount()).toBe(1)
  })
})
