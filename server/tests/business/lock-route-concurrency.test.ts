import { createServer, type Server } from 'node:http'
import { sql } from 'drizzle-orm'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { buildApp } from '../../src/app-builder.js'
import { computerTokenHash } from '../../src/computer-token.js'
import type { ServerDatabase } from '../../src/db/database.js'
import { agents, computers, repos, sessions, tasks, teams } from '../../src/db/schema.js'
import { createServerDependencies, type ServerDependencies } from '../../src/dependencies.js'
import { toNodeHandler } from '../../src/http-bridge.js'
import { clearRepoVisibilityCache } from '../../src/repo-visibility.js'
import { createRouter } from '../../src/router-setup.js'
import type { SearchSystem } from '../../src/search/search-service.js'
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

async function daemonRpc(method: string, params: unknown, computerToken: string) {
  const response = await fetch(`${base}/api/${method}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Computer ${computerToken}` },
    body: JSON.stringify(params),
  })
  return { response, body: (await response.json()) as Record<string, unknown> }
}

beforeEach(async () => {
  target = await openTestDatabase('lock_route_concurrency')
  db = target.database
  A = await seedUser('lock-owner-a', true)
  B = await seedUser('lock-member-b')
  await db.orm.execute(sql`UPDATE "teams" SET "ownerUserId"=${A.id} WHERE "id"=1`)
  await db.orm.insert(teams).values({
    id: 100,
    ownerUserId: A.id,
    name: 'lock-team-100',
    createdAt: 1,
    updatedAt: 1,
  })
  await db.orm.insert(repos).values([
    {
      id: 1,
      teamId: 1,
      name: 'Lock repo 1',
      repoType: 'git',
      gitUrl: 'git@example/lock1.git',
      createdAt: 1,
      updatedAt: 1,
    },
    {
      id: 100,
      teamId: 100,
      name: 'Lock repo 100',
      repoType: 'git',
      gitUrl: 'git@example/lock100.git',
      createdAt: 1,
      updatedAt: 1,
    },
  ])
  // 未开始的任务（没有执行者、没有会话）：允许换归属。
  await db.orm.insert(tasks).values({
    id: 1,
    teamId: 1,
    repoId: 1,
    title: 'Lock task',
    status: 'open',
    createdByUserId: A.id,
    createdAt: 1,
    updatedAt: 1,
  })
  // 未开始的第二个任务：换归属用例用（task 1 已绑定 Agent 与会话，不能换归属）。
  await db.orm.insert(tasks).values({
    id: 2,
    teamId: 1,
    repoId: 1,
    title: 'Lock task 2',
    status: 'open',
    createdByUserId: A.id,
    createdAt: 1,
    updatedAt: 1,
  })
  // 一台接入器 + 一个 Agent + 一个进行中的会话：上下文重置要按这个会话自己的电脑鉴权。
  const computerToken = `9001.${Buffer.alloc(32, 0x93).toString('base64url')}`
  await db.orm.insert(computers).values({
    id: 9001,
    ownerUserId: A.id,
    name: 'Lock PC',
    instanceId: 'lock-inst',
    tokenHash: computerTokenHash(computerToken),
    createdAt: 1,
    updatedAt: 1,
  })
  await db.orm.insert(agents).values({
    id: 9001,
    computerId: 9001,
    name: 'Lock Agent',
    runtimeType: 'claude',
    createdAt: 1,
    updatedAt: 1,
  })
  await db.orm.execute(sql`UPDATE "tasks" SET "agentIds"='[9001]'::jsonb WHERE "id"=1`)
  await db.orm.insert(sessions).values({
    id: 9001,
    taskId: 1,
    agentId: 9001,
    computerId: 9001,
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

/** 死锁在接口层的表现是 ObjectInUse（409「数据对象发生冲突」）。 */
function codes(results: Array<{ body: Record<string, unknown> }>): string[] {
  return results.map((item) => String(item.body.code ?? 'ok'))
}

describe('并发：归属变更与团队删除（删掉任务侧团队锁后）', () => {
  it('建任务 ↔ 删团队：不出现 409 死锁，删团队按有活库拒绝', async () => {
    const results = await Promise.all([
      rpc('task/create', { repoId: 1, title: '并发建任务' }, A.token),
      rpc('team/delete', { id: 1 }, A.token),
    ])
    expect(codes(results)).not.toContain('ObjectInUse')
    const [created, deleted] = results
    expect(created.body.id).toBeDefined()
    expect(deleted.body.code).toBe('TeamHasRepos')
    const team = await target.one<{ deletedAt: string | null }>(
      'SELECT "deletedAt"::text AS "deletedAt" FROM "teams" WHERE "id"=1',
    )
    expect(team?.deletedAt).toBeNull()
  })

  it('任务换团队 ↔ 删目标团队：不出现 409 死锁', async () => {
    const results = await Promise.all([
      rpc('task/update', { id: 2, teamId: 100, repoId: 100 }, A.token),
      rpc('team/delete', { id: 100 }, A.token),
    ])
    expect(codes(results)).not.toContain('ObjectInUse')
    expect(results[1]?.body.code).toBe('TeamHasRepos')
    const moved = await target.one<{ teamId: number; repoId: number }>(
      'SELECT "teamId"::int AS "teamId", "repoId"::int AS "repoId" FROM "tasks" WHERE "id"=2',
    )
    // 团队没被删掉，任务换过去是允许的；不允许的是「任务落进已删团队」。
    expect(moved?.teamId).toBe(100)
  })
})

describe('并发：唯一性与条件写（删掉行锁后）', () => {
  it('并发两次加团队成员：成员一行、审计一条', async () => {
    const results = await Promise.all([
      rpc('team/addMember', { teamId: 1, userId: B.id }, A.token),
      rpc('team/addMember', { teamId: 1, userId: B.id }, A.token),
    ])
    expect(results.every((item) => item.response.status === 200)).toBe(true)
    const rows = await target.query<{ count: number }>(
      `SELECT count(*)::int AS count FROM "teamMembers" WHERE "teamId"=1 AND "userId"=${B.id}`,
    )
    expect(rows[0]?.count).toBe(1)
    const audits = await target.query<{ count: number }>(
      `SELECT count(*)::int AS count FROM "auditEvents" WHERE "action"='team/addMember' AND "targetId"='1' AND "after"->>'userId'='${B.id}'`,
    )
    expect(audits[0]?.count).toBe(1)
  })

  it('并发两次归档同一个库：归档一次、审计一条', async () => {
    const results = await Promise.all([
      rpc('repo/setArchived', { id: 1, archived: true }, A.token),
      rpc('repo/setArchived', { id: 1, archived: true }, A.token),
    ])
    expect(results.every((item) => item.response.status === 200)).toBe(true)
    const rows = await target.query<{ archivedAt: string | null }>(
      'SELECT "archivedAt"::text AS "archivedAt" FROM "repos" WHERE "id"=1',
    )
    expect(rows[0]?.archivedAt).not.toBeNull()
    const audits = await target.query<{ count: number }>(
      `SELECT count(*)::int AS count FROM "auditEvents" WHERE "action"='repo/setArchived' AND "targetId"='1'`,
    )
    expect(audits[0]?.count).toBe(1)
  })

  it('并发两次撤销同一程序令牌：都返回 200、审计一条', async () => {
    const created = await rpc('programToken/create', { name: 'lock-token' }, A.token)
    const id = Number(created.body.id)
    expect(id).toBeGreaterThan(0)
    const results = await Promise.all([
      rpc('programToken/revoke', { id }, A.token),
      rpc('programToken/revoke', { id }, A.token),
    ])
    expect(results.every((item) => item.response.status === 200)).toBe(true)
    const audits = await target.query<{ count: number }>(
      `SELECT count(*)::int AS count FROM "auditEvents" WHERE "action"='programToken/revoke' AND "targetId"='${id}'`,
    )
    expect(audits[0]?.count).toBe(1)
  })
})

describe('并发：上下文重置与关闭会话（改序为任务 → 会话）', () => {
  it('重置 ↔ 关闭：不出现 409 死锁，结局一致', async () => {
    const computerToken = `9001.${Buffer.alloc(32, 0x93).toString('base64url')}`
    const results = await Promise.all([
      daemonRpc('daemon/session/contextReset', { sessionId: 9001 }, computerToken),
      rpc('session/close', { sessionId: 9001 }, A.token),
    ])
    const codes = results.map((item) => String(item.body.code ?? 'ok'))
    expect(codes).not.toContain('ObjectInUse')
    expect(codes).not.toContain('InternalError')
    expect(results[0]?.response.status).toBe(200)
    expect(results[1]?.response.status).toBe(200)
    const rows = await target.query<{ id: number; desiredState: string }>(
      'SELECT "id"::int AS "id", "desiredState"::text AS "desiredState" FROM "sessions" WHERE "taskId"=1 ORDER BY "id"',
    )
    const old = rows.find((row) => row.id === 9001)
    expect(old?.desiredState).toBe('ended')
    expect(rows.filter((row) => row.desiredState === 'active').length).toBeLessThanOrEqual(1)
  })
})

describe('并发：删库时的任务加锁顺序（ADR-004 任务按 id 升序）', () => {
  /**
   * repo/delete 逐个锁任务时按索引顺序（updatedAt）取锁，撤权是 `ORDER BY tasks.id`
   * 一次批量锁。两边的任务集合重叠、方向相反时会 40P01（接口层 409 ObjectInUse）。
   *
   * 构造方式：任务 id 倒序插入（heap 顺序 = id 降序），updatedAt 也随 id 递减
   * （索引顺序 = id 降序），所以不论走顺序扫描还是索引扫描，repo/delete 都是降序加锁。
   */
  it('repo/delete ↔ user/disable：30 轮都不出现 409 死锁', async () => {
    const TASK_COUNT = 12
    for (let round = 1; round <= 30; round += 1) {
      const victim = await seedUser(`lock-repo-delete-${round}`)
      const computerId = 9100 + round
      const agentId = 9100 + round
      const repoId = 20000 + round
      const taskBase = 21000 + round * 100
      await db.orm.insert(computers).values({
        id: computerId,
        ownerUserId: victim.id,
        name: `Lock PC ${round}`,
        instanceId: `lock-inst-${round}`,
        tokenHash: computerTokenHash(`9100.${Buffer.alloc(32, 0x94).toString('base64url')}`),
        createdAt: 1,
        updatedAt: 1,
      })
      await db.orm.insert(agents).values({
        id: agentId,
        computerId,
        name: `Lock Agent ${round}`,
        runtimeType: 'claude',
        createdAt: 1,
        updatedAt: 1,
      })
      await db.orm.insert(repos).values({
        id: repoId,
        teamId: 1,
        name: `Lock delete repo ${round}`,
        repoType: 'git',
        gitUrl: `git@example/delete${round}.git`,
        createdAt: 1,
        updatedAt: 1,
      })
      // 倒序插入 + updatedAt 随 id 递减：heap 顺序与索引顺序都是 id 降序。
      const taskIds = Array.from(
        { length: TASK_COUNT },
        (_, index) => taskBase + TASK_COUNT - 1 - index,
      )
      await db.orm.insert(tasks).values(
        taskIds.map((taskId) => ({
          id: taskId,
          teamId: 1,
          repoId,
          title: `Lock delete task ${taskId}`,
          status: 'open',
          agentIds: [agentId],
          createdByUserId: A.id,
          createdAt: 1,
          updatedAt: 1_000_000 - taskId,
        })),
      )
      const results = await Promise.all([
        rpc('repo/delete', { id: repoId }, A.token),
        rpc('user/disable', { id: victim.id, disabled: true }, A.token),
      ])
      const resultCodes = codes(results)
      expect(resultCodes, `round ${round} 出现死锁：${JSON.stringify(resultCodes)}`).not.toContain(
        'ObjectInUse',
      )
      expect(results[0]?.response.status, `round ${round} 删库失败`).toBe(200)
      expect(results[1]?.response.status, `round ${round} 停用失败`).toBe(200)
      const repo = await target.one<{ deletedAt: string | null }>(
        `SELECT "deletedAt"::text AS "deletedAt" FROM "repos" WHERE "id"=${repoId}`,
      )
      expect(repo?.deletedAt, `round ${round} 库未删除`).not.toBeNull()
    }
  }, 120_000)

  it('repo/update 换团队 ↔ user/disable：30 轮都不出现 409 死锁', async () => {
    const TASK_COUNT = 12
    for (let round = 1; round <= 30; round += 1) {
      const victim = await seedUser(`lock-repo-move-${round}`)
      const computerId = 9300 + round
      const agentId = 9300 + round
      const repoId = 30000 + round
      const taskBase = 31000 + round * 100
      await db.orm.insert(computers).values({
        id: computerId,
        ownerUserId: victim.id,
        name: `Lock PC move ${round}`,
        instanceId: `lock-inst-move-${round}`,
        tokenHash: computerTokenHash(`9300.${Buffer.alloc(32, 0x95).toString('base64url')}`),
        createdAt: 1,
        updatedAt: 1,
      })
      await db.orm.insert(agents).values({
        id: agentId,
        computerId,
        name: `Lock Agent move ${round}`,
        runtimeType: 'claude',
        createdAt: 1,
        updatedAt: 1,
      })
      await db.orm.insert(repos).values({
        id: repoId,
        teamId: 1,
        name: `Lock move repo ${round}`,
        repoType: 'git',
        gitUrl: `git@example/move${round}.git`,
        createdAt: 1,
        updatedAt: 1,
      })
      const taskIds = Array.from(
        { length: TASK_COUNT },
        (_, index) => taskBase + TASK_COUNT - 1 - index,
      )
      await db.orm.insert(tasks).values(
        taskIds.map((taskId) => ({
          id: taskId,
          teamId: 1,
          repoId,
          title: `Lock move task ${taskId}`,
          status: 'open',
          agentIds: [agentId],
          createdByUserId: A.id,
          createdAt: 1,
          updatedAt: 1_000_000 - taskId,
        })),
      )
      const results = await Promise.all([
        rpc('repo/update', { id: repoId, teamId: 100 }, A.token),
        rpc('user/disable', { id: victim.id, disabled: true }, A.token),
      ])
      const resultCodes = codes(results)
      expect(resultCodes, `round ${round} 出现死锁：${JSON.stringify(resultCodes)}`).not.toContain(
        'ObjectInUse',
      )
      expect(results[0]?.response.status, `round ${round} 换团队失败`).toBe(200)
      expect(results[1]?.response.status, `round ${round} 停用失败`).toBe(200)
      const repo = await target.one<{ teamId: number }>(
        `SELECT "teamId"::int AS "teamId" FROM "repos" WHERE "id"=${repoId}`,
      )
      expect(repo?.teamId, `round ${round} 库未换团队`).toBe(100)
    }
  }, 120_000)
})
