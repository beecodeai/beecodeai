import { createServer, type Server } from 'node:http'
import { sql } from 'drizzle-orm'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { buildApp } from '../../src/app-builder.js'
import type { ServerDatabase } from '../../src/db/database.js'
import { agents, computers, repos, sessions, tasks, teams } from '../../src/db/schema.js'
import { createServerDependencies, type ServerDependencies } from '../../src/dependencies.js'
import { toNodeHandler } from '../../src/http-bridge.js'
import { clearRepoVisibilityCache } from '../../src/repo-visibility.js'
import { createRouter } from '../../src/router-setup.js'
import type { SearchSystem } from '../../src/search/search-service.js'
import { ensureSystemTestRepo } from '../../src/system-test-repo.js'
import { createTestDaemonTransport } from '../fixtures/daemon-transport.js'
import { humanHeaders, seedHumanSession } from '../fixtures/human-session.js'
import { type OpenTestDatabase, openTestDatabase } from '../fixtures/postgres.js'

let target: OpenTestDatabase
let db: ServerDatabase
let deps: ServerDependencies
let server: Server
let base = ''
let A = { id: 0, token: '' }
let B = { id: 0, token: '' }
let C = { id: 0, token: '' }

const search: SearchSystem = {
  configured: false,
  start: async () => undefined,
  stop: async () => undefined,
  async search(): Promise<never> {
    throw new Error('search not used')
  },
  async status(): Promise<never> {
    throw new Error('search not used')
  },
  async requestRebuild(): Promise<never> {
    throw new Error('search not used')
  },
  health() {
    return { state: 'normal', pendingDocuments: 0, oldestPendingAt: null }
  },
}

async function seedUser(label: string, isSuperAdmin = false) {
  const token = await seedHumanSession(db, label, { isSuperAdmin })
  const row = await target.one<{ id: number }>('SELECT max(id)::int AS id FROM users')
  if (!row) throw new Error('seed user failed')
  return { id: row.id, token }
}

async function rpc(method: string, params: unknown = {}, token?: string) {
  const response = await fetch(`${base}/api/${method}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...(token ? humanHeaders(token) : {}) },
    body: JSON.stringify(params),
  })
  return { response, body: (await response.json()) as Record<string, unknown> }
}

beforeEach(async () => {
  target = await openTestDatabase('repo_team_move')
  db = target.database
  A = await seedUser('move-owner-a', true)
  B = await seedUser('move-member-b')
  C = await seedUser('move-agent-owner-c')
  // team1 = A 负责，B 是成员；team2 = A 负责（搬库目标）
  await db.orm.execute(sql`UPDATE "teams" SET "ownerUserId"=${A.id} WHERE "id"=1`)
  await db.orm.insert(teams).values({
    id: 100,
    ownerUserId: A.id,
    name: 'move-team-2',
    createdAt: 1,
    updatedAt: 1,
  })
  await db.orm.insert(repos).values([
    {
      id: 1,
      teamId: 1,
      name: 'Move repo',
      repoType: 'git',
      gitUrl: 'git@example/move.git',
      createdAt: 1,
      updatedAt: 1,
    },
    {
      id: 2,
      teamId: 1,
      name: 'Owner blocked repo',
      repoType: 'git',
      gitUrl: 'git@example/blocked.git',
      createdAt: 1,
      updatedAt: 1,
    },
    {
      id: 3,
      teamId: 100,
      name: 'Target empty repo',
      repoType: 'empty',
      createdAt: 1,
      updatedAt: 1,
    },
  ])
  await db.orm.insert(tasks).values([
    { id: 1, repoId: 1, teamId: 1, title: '开放任务', status: 'open', createdAt: 1, updatedAt: 1 },
    {
      id: 2,
      repoId: 1,
      teamId: 1,
      title: '已关闭任务',
      status: 'closed',
      closedAt: 2,
      createdAt: 1,
      updatedAt: 2,
    },
    {
      id: 3,
      repoId: 2,
      teamId: 1,
      title: '负责人不在目标团队',
      status: 'open',
      ownerUserId: B.id,
      createdAt: 1,
      updatedAt: 1,
    },
  ])
  await db.orm.insert(computers).values({
    id: 1,
    ownerUserId: C.id,
    name: 'move-computer',
    createdAt: 1,
    updatedAt: 1,
  })
  await db.orm.insert(agents).values({
    id: 1,
    computerId: 1,
    name: 'move-agent',
    runtimeType: 'claude',
    createdAt: 1,
    updatedAt: 1,
  })
  await db.orm.execute(sql`UPDATE "tasks" SET "agentIds"='[1]'::jsonb WHERE "id"=1`)
  await db.orm.insert(sessions).values({
    id: 1,
    taskId: 1,
    agentId: 1,
    computerId: 1,
    desiredState: 'active',
    createdAt: 1,
    updatedAt: 1,
  })
  await target.syncIdentities()
  deps = createServerDependencies(db, {
    daemonTransport: createTestDaemonTransport(db),
    publicUrl: 'https://center.example.test',
    search,
  })
  server = createServer(toNodeHandler(buildApp({ deps, router: createRouter() }), deps))
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('missing address')
  base = `http://127.0.0.1:${address.port}`
  clearRepoVisibilityCache()
})

afterEach(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()))
  await deps.coordinator.stop()
  await target.cleanup()
})

describe('repo/update 改归属团队', () => {
  it('迁移全部任务（含已关闭）并返回会话/失联 Agent 计数', async () => {
    const { response, body } = await rpc('repo/update', { id: 1, teamId: 100 }, A.token)
    expect(response.status).toBe(200)
    expect(body.movedTaskCount).toBe(2)
    expect(body.activeSessionCount).toBe(1)
    expect(body.detachedAgentCount).toBe(1)

    const moved = await target.one<{ teamId: number }>(
      'SELECT "teamId"::int AS "teamId" FROM repos WHERE id=1',
    )
    expect(moved?.teamId).toBe(100)
    const rows = await target.query<{ status: string; teamId: number }>(
      'SELECT status, "teamId"::int AS "teamId" FROM tasks WHERE "repoId"=1 ORDER BY id',
    )
    expect(rows.map((row) => [row.status, row.teamId])).toEqual([
      ['open', 100],
      ['closed', 100],
    ])
  })

  it('目标团队有同名库时返回可读错误并整事务回滚', async () => {
    await db.orm.insert(repos).values({
      id: 4,
      teamId: 100,
      name: 'Move repo',
      repoType: 'empty',
      createdAt: 1,
      updatedAt: 1,
    })
    const result = await rpc('repo/update', { id: 1, teamId: 100 }, A.token)
    expect(result.response.status).toBe(409)
    expect(result.body.code).toBe('ObjectAlreadyExists')
    expect(result.body.message).toBe('该团队下已有同名代码库，请先改名')
    const repo = await target.one<{ teamId: number }>(
      'SELECT "teamId"::int AS "teamId" FROM repos WHERE id=1',
    )
    expect(repo?.teamId).toBe(1)
    const tasks = await target.query<{ teamId: number }>(
      'SELECT "teamId"::int AS "teamId" FROM tasks WHERE "repoId"=1 ORDER BY id',
    )
    expect(tasks.map((row) => row.teamId)).toEqual([1, 1])
  })

  it('开放任务负责人不在目标团队时拒绝并列出任务', async () => {
    const { response, body } = await rpc('repo/update', { id: 2, teamId: 100 }, A.token)
    expect(response.status).toBe(409)
    expect(body.code).toBe('TaskOwnerNotInTeam')
    const data = body.data as {
      teamId: number
      total: number
      tasks: Array<{ id: number; title: string; ownerUserId: number }>
    }
    expect(data.teamId).toBe(100)
    expect(data.total).toBe(1)
    expect(data.tasks[0]).toMatchObject({ id: 3, title: '负责人不在目标团队', ownerUserId: B.id })
    const unchanged = await target.one<{ teamId: number }>(
      'SELECT "teamId"::int AS "teamId" FROM repos WHERE id=2',
    )
    expect(unchanged?.teamId).toBe(1)
  })
})

describe('system 团队库 by-id 404', () => {
  it('get/update/delete 在权限之前返回 404', async () => {
    const { repoId, teamId } = await ensureSystemTestRepo(db.orm)
    expect(teamId).toBeGreaterThan(0)
    for (const [method, params] of [
      ['repo/get', { id: repoId }],
      ['repo/update', { id: repoId, name: 'x' }],
      ['repo/delete', { id: repoId }],
    ] as const) {
      const result = await rpc(method, params, A.token)
      expect(result.response.status, method).toBe(404)
      expect(result.body.code, method).toBe('ObjectNotFound')
    }
  })
})

describe('task/create 与 task/update 的团队/库归属', () => {
  it('task/get 与 task/list 的 teamId/repoId 始终是 number', async () => {
    const created = await rpc('task/create', { repoId: 1, title: '契约' }, A.token)
    const taskId = Number(created.body.id)
    const got = await rpc('task/get', { id: taskId }, A.token)
    expect(got.response.status).toBe(200)
    expect(typeof got.body.teamId).toBe('number')
    expect(typeof got.body.repoId).toBe('number')
    expect(got.body.repoId).toBe(1)

    const listed = await rpc('task/list', { limit: 50 }, A.token)
    expect(listed.response.status).toBe(200)
    const item = (listed.body.items as Array<Record<string, unknown>>).find(
      (row) => Number(row.id) === taskId,
    )
    expect(item).toBeDefined()
    expect(typeof item?.teamId).toBe('number')
    expect(typeof item?.repoId).toBe('number')
  })

  it('task/create 必须给 repoId；只给 teamId 拒绝', async () => {
    const missing = await rpc('task/create', { teamId: 100, title: '缺库' }, A.token)
    expect(missing.response.status).toBe(400)
    expect(missing.body.code).toBe('InvalidParams')
  })

  it('task/create 的 teamId 与 repoId 不一致时 RepoNotInTeam', async () => {
    const result = await rpc('task/create', { teamId: 1, repoId: 3, title: '错配' }, A.token)
    expect(result.response.status).toBe(409)
    expect(result.body.code).toBe('RepoNotInTeam')
  })

  it('task/update 同时换团队和库，写 task/setTeam 审计', async () => {
    const created = await rpc('task/create', { repoId: 1, title: '待搬任务' }, A.token)
    const taskId = Number(created.body.id)

    const moved = await rpc('task/update', { id: taskId, teamId: 100, repoId: 3 }, A.token)
    expect(moved.response.status).toBe(200)
    expect(moved.body).toMatchObject({ teamId: 100, repoId: 3 })

    const audit = await target.one<{ count: number }>(
      `SELECT count(*)::int AS count FROM "auditEvents" WHERE action='task/setTeam' AND "targetId"=$1 AND outcome='success'`,
      [taskId],
    )
    expect(audit?.count).toBe(1)
  })

  it('repoId=null 被 schema 拒绝；已开始任务拒绝换库', async () => {
    const created = await rpc('task/create', { repoId: 2, title: '换库任务' }, A.token)
    const taskId = Number(created.body.id)
    const cleared = await rpc('task/update', { id: taskId, repoId: null }, A.token)
    expect(cleared.response.status).toBe(400)

    const started = await rpc('task/update', { id: 1, repoId: 2 }, A.token)
    expect(started.response.status).toBe(409)
    expect(started.body.code).toBe('TaskStarted')
  })
})
