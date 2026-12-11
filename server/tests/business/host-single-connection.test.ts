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
import { createTestDaemonTransport } from '../fixtures/daemon-transport.js'
import { humanHeaders, seedHumanSession } from '../fixtures/human-session.js'
import { type OpenTestDatabase, openTestDatabase } from '../fixtures/postgres.js'
import { encryptSeededSecrets } from '../fixtures/secrets.js'

/**
 * 主机版（Android）形态回归：数据库是单连接 PGlite，Server 池上限被钉成 1
 * （`ServerRuntime` 注入 BEECODEAI_SERVER_DATABASE_POOL_MAX=1，DB 进程 MAX_CONNECTIONS=1）。
 *
 * 这类形态下，「事务里再走池查询」会一直等到 connectionTimeoutMillis（10s）才失败，
 * 请求变成 500 `InternalError`，同时期整个 Server 的数据库访问都被占住。
 * 每个用例都断言「拿到业务结果、且不是 10s 超时」——时间预算取 2s，远小于 10s 超时。
 */
const FAST_MS = 2_000

let root: string
let server: Server
let base: string
let target: OpenTestDatabase
let deps: ServerDependencies
let humanToken: string
let humanUserId: number

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), 'host-single-connection-'))
  target = await openTestDatabase('host_single_connection', { poolMax: 1 })
  humanToken = await seedHumanSession(target.database, 'host-single-connection')
  const [user] = await target.query<{ id: number }>(
    'SELECT "id"::int AS "id" FROM "users" ORDER BY "id" ASC LIMIT 1',
  )
  if (!user) throw new Error('missing test user')
  humanUserId = Number(user.id)
  deps = createServerDependencies(target.database, {
    daemonTransport: createTestDaemonTransport(target.database),
    publicUrl: 'https://center.example.test',
    attachmentDir: join(root, 'attachments'),
  })
  server = createServer(toNodeHandler(buildApp({ deps, router: createRouter() }), deps))
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('missing address')
  base = `http://127.0.0.1:${address.port}`
})

afterEach(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()))
  await target.cleanup()
  rmSync(root, { recursive: true, force: true })
})

async function rpc(method: string, params: unknown = {}) {
  const started = Date.now()
  const response = await fetch(`${base}/api/${method}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...humanHeaders(humanToken) },
    body: JSON.stringify(params),
  })
  return {
    response,
    body: (await response.json()) as Record<string, unknown>,
    durationMs: Date.now() - started,
  }
}

async function agentRpc(computerToken: string, sessionId: number, method: string, params: unknown) {
  const started = Date.now()
  const response = await fetch(`${base}/api/${method}`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      authorization: `Computer ${computerToken}`,
      'x-beecodeai-caller-session-id': String(sessionId),
    },
    body: JSON.stringify(params),
  })
  return {
    response,
    body: (await response.json()) as Record<string, unknown>,
    durationMs: Date.now() - started,
  }
}

/** 造一台带 token 的电脑 + 一个 Agent，并让 Agent 成为某任务 executor 以便拿会话。 */
async function seedAgentOnTask(taskId: number) {
  const computerToken = `1.${Buffer.alloc(32, 0x37).toString('base64url')}`
  await target.client.query(
    'INSERT INTO "computers" ("id","ownerUserId","name","tokenHash","createdAt","updatedAt") VALUES (1,$1,$2,$3,1,1)',
    [humanUserId, '主机版电脑', computerTokenHash(computerToken)],
  )
  await encryptSeededSecrets(target.database.orm)
  await target.client.query(
    'INSERT INTO "agents" ("id","name","computerId","runtimeType","createdAt","updatedAt") VALUES (1,$1,1,$2,1,1)',
    ['主机版助手', 'claude'],
  )
  await target.syncIdentities()
  await rpc('comment/create', {
    taskId,
    content: '',
    agentChanges: [{ action: 'assign_agent', agentId: 1 }],
  })
  const session = await target.one<{ id: number }>(
    'SELECT "id"::int AS "id" FROM "sessions" WHERE "taskId"=$1 AND "agentId"=1 AND "desiredState"=$2',
    [taskId, 'active'],
  )
  if (!session) throw new Error('expected an active session')
  return { computerToken, sessionId: Number(session.id) }
}

describe('主机版单连接池（pool max=1）', () => {
  it('首跑：配置模型服务后创建第一位智能体成功，且不等连接超时', async () => {
    expect((await rpc('computer/create', { name: '主机版电脑' })).response.status).toBe(200)
    const provider = await rpc('modelProvider/create', {
      name: 'DeepSeek',
      apiKey: 'test-key',
      anthropicUrl: 'https://api.deepseek.test',
      // 模型 ID 里带方括号是真实输入（诊断截图里就是 deepseek-flash[1m]），不能成为失败原因。
      models: [{ id: 'deepseek-flash[1m]' }],
    })
    expect(provider.response.status).toBe(200)

    const created = await rpc('agent/create', {
      name: '第一位智能体',
      computerId: 1,
      providerId: 1,
      runtimeType: 'claude',
      modelId: 'deepseek-flash[1m]',
      modelApi: 'anthropic.messages',
      reasoningEffort: null,
    })
    expect(created.response.status).toBe(200)
    expect(created.body).toMatchObject({
      computerId: 1,
      providerId: 1,
      modelId: 'deepseek-flash[1m]',
    })
    expect(created.durationMs).toBeLessThan(FAST_MS)
  })

  it('Agent 设置父任务：拿业务结果（200/403），不是 10s 超时后的 500', async () => {
    const repo = await rpc('repo/create', {
      teamId: 1,
      name: '主机版代码库',
      repoType: 'git',
      gitUrl: 'git@example/host.git',
    })
    expect(repo.response.status).toBe(200)
    const parent = await rpc('task/create', { repoId: Number(repo.body.id), title: '父任务' })
    const child = await rpc('task/create', { repoId: Number(repo.body.id), title: '子任务' })
    const { computerToken, sessionId } = await seedAgentOnTask(Number(child.body.id))

    const result = await agentRpc(computerToken, sessionId, 'task/setParent', {
      id: Number(child.body.id),
      parentTaskId: Number(parent.body.id),
    })
    expect(result.response.status).toBe(200)
    expect(result.durationMs).toBeLessThan(FAST_MS)
  })

  it('Agent 关闭任务：权限拒绝要立刻返回 403，不能退化成 10s 超时 500', async () => {
    const repo = await rpc('repo/create', {
      teamId: 1,
      name: '主机版代码库',
      repoType: 'git',
      gitUrl: 'git@example/host.git',
    })
    expect(repo.response.status).toBe(200)
    const task = await rpc('task/create', { repoId: Number(repo.body.id), title: '待关闭任务' })
    const { computerToken, sessionId } = await seedAgentOnTask(Number(task.body.id))

    const result = await agentRpc(computerToken, sessionId, 'task/close', {
      id: Number(task.body.id),
    })
    // 普通 Agent（非特权、非父 executor）没有关闭权限：这是业务拒绝，不是服务器故障。
    expect(result.response.status).toBe(403)
    expect(result.body.code).toBe('PermissionDenied')
    expect(result.durationMs).toBeLessThan(FAST_MS)
  })

  it('代码库换团队：迁移成功并带回目标团队名', async () => {
    const team = await rpc('team/create', { name: '目标团队' })
    expect(team.response.status).toBe(200)
    const repo = await rpc('repo/create', {
      teamId: 1,
      name: '待迁移代码库',
      repoType: 'git',
      gitUrl: 'git@example/move.git',
    })
    expect(repo.response.status).toBe(200)

    const moved = await rpc('repo/update', {
      id: Number(repo.body.id),
      teamId: Number(team.body.id),
    })
    expect(moved.response.status).toBe(200)
    expect(moved.body).toMatchObject({ teamName: '目标团队' })
    expect(moved.durationMs).toBeLessThan(FAST_MS)
  })
})
