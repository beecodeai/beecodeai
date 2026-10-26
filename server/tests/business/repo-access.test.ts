import { mkdtempSync, rmSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { sql } from 'drizzle-orm'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { buildApp } from '../../src/app-builder.js'
import type { ServerDatabase } from '../../src/db/database.js'
import { repos, tasks, teams } from '../../src/db/schema.js'
import { createServerDependencies, type ServerDependencies } from '../../src/dependencies.js'
import { toNodeHandler } from '../../src/http-bridge.js'
import { clearRepoVisibilityCache } from '../../src/repo-visibility.js'
import { createRouter } from '../../src/router-setup.js'
import type { SearchSystem } from '../../src/search/search-service.js'
import { createTestDaemonTransport } from '../fixtures/daemon-transport.js'
import { humanHeaders, seedHumanSession } from '../fixtures/human-session.js'
import { type OpenTestDatabase, openTestDatabase } from '../fixtures/postgres.js'

let root = ''
let target: OpenTestDatabase
let db: ServerDatabase
let deps: ServerDependencies
let server: Server
let base = ''
let A = { id: 0, token: '' }
let B = { id: 0, token: '' }
let C = { id: 0, token: '' }
let S = { id: 0, token: '' }
let searched: Parameters<SearchSystem['search']>[0] | undefined

const search: SearchSystem = {
  configured: true,
  start: async () => undefined,
  stop: async () => undefined,
  async search(input) {
    searched = input
    return { estimatedTotalHits: 0, hits: [] }
  },
  async status(): Promise<never> {
    throw new Error('search/status not used')
  },
  async requestRebuild(): Promise<never> {
    throw new Error('search/rebuild not used')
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

/**
 * by-id 读门（repo-read-scope.ts）的非成员负例：5 个入口命中一律 403。
 * repo/get、repo/setPinned、task/get、task/getEvents、task/setOwner。
 */
async function expectByidDenied(
  token: string,
  repoId: number,
  taskId: number,
  targetUserId: number,
) {
  expect((await rpc('repo/get', { id: repoId }, token)).response.status).toBe(403)
  expect((await rpc('repo/setPinned', { id: repoId, pinned: true }, token)).response.status).toBe(
    403,
  )
  expect((await rpc('task/get', { id: taskId }, token)).response.status).toBe(403)
  expect((await rpc('task/getEvents', { taskId }, token)).response.status).toBe(403)
  expect(
    (await rpc('task/setOwner', { id: taskId, userId: targetUserId }, token)).response.status,
  ).toBe(403)
}

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), 'repo-access-'))
  target = await openTestDatabase('repo_access')
  db = target.database
  A = await seedUser('owner-a')
  B = await seedUser('member-b')
  C = await seedUser('stranger-c')
  S = await seedUser('superadmin-s', true)
  // team1 = A 负责 + B 成员，放 repo1；team2 = A 负责，放 repo2。
  await db.orm.execute(sql`UPDATE "teams" SET "ownerUserId"=${A.id} WHERE "id"=1`)
  await db.orm.insert(teams).values({
    id: 100,
    ownerUserId: A.id,
    name: 'access-team-2',
    createdAt: 1,
    updatedAt: 1,
  })
  await db.orm.insert(repos).values([
    {
      id: 1,
      teamId: 1,
      name: 'Access repo 1',
      repoType: 'git',
      gitUrl: 'git@example/one.git',
      createdAt: 1,
      updatedAt: 1,
    },
    {
      id: 2,
      teamId: 100,
      name: 'Access repo 2',
      repoType: 'git',
      gitUrl: 'git@example/two.git',
      createdAt: 1,
      updatedAt: 1,
    },
  ])
  await db.orm.insert(tasks).values([
    { id: 1, repoId: 1, teamId: 1, title: 'Task 1', status: 'open', createdAt: 1, updatedAt: 1 },
    { id: 2, repoId: 2, teamId: 100, title: 'Task 2', status: 'open', createdAt: 1, updatedAt: 1 },
  ])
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
  await rpc('team/addMember', { teamId: 1, userId: B.id }, A.token)
  clearRepoVisibilityCache()
})

afterEach(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()))
  await deps.coordinator.stop()
  await target.cleanup()
  rmSync(root, { recursive: true, force: true })
})

describe('repo read access (member-only)', () => {
  it('成员可读：owner A 与成员 B 可读 repo1 / task1', async () => {
    expect((await rpc('repo/get', { id: 1 }, A.token)).response.status).toBe(200)
    expect((await rpc('task/get', { id: 1 }, A.token)).response.status).toBe(200)
    expect((await rpc('repo/get', { id: 1 }, B.token)).response.status).toBe(200)
    expect((await rpc('task/get', { id: 1 }, B.token)).response.status).toBe(200)
  })

  it('部分可见：B 只看到 repo1，分库过滤与部分剔除', async () => {
    const repoIds = ((await rpc('repo/list', {}, B.token)).body.items as Array<{ id: number }>).map(
      (row) => row.id,
    )
    expect(repoIds).toEqual([1])
    const taskIds = (
      (await rpc('task/list', { limit: 50 }, B.token)).body.items as Array<{ id: number }>
    ).map((row) => row.id)
    expect(taskIds).toEqual([1])

    searched = undefined
    expect(
      (await rpc('task/search', { query: 'x', teamIds: [1, 100] }, B.token)).response.status,
    ).toBe(200)
    expect(searched?.teamIds).toEqual([1])
    searched = undefined
    expect(
      (await rpc('task/search', { query: 'x', teamIds: [100] }, B.token)).response.status,
    ).toBe(403)
    searched = undefined
    await rpc('task/search', { query: 'x' }, B.token)
    expect(searched?.teamIds).toEqual([1, 3])
  })

  it('全部不可见：C 列表为空、指定集合 403、空页不调搜索', async () => {
    const repoIds = ((await rpc('repo/list', {}, C.token)).body.items as Array<{ id: number }>).map(
      (row) => row.id,
    )
    expect(repoIds).toEqual([])
    const taskIds = (
      (await rpc('task/list', { limit: 50 }, C.token)).body.items as Array<{ id: number }>
    ).map((row) => row.id)
    expect(taskIds).toEqual([])
    expect((await rpc('task/search', { query: 'x', teamIds: [1] }, C.token)).response.status).toBe(
      403,
    )
    const missing = await rpc('task/search', { query: 'x', teamIds: [999] }, C.token)
    expect(missing.response.status).toBe(400)
    expect(missing.body.code).toBe('InvalidParams')
    searched = undefined
    const empty = await rpc('task/search', { query: 'x' }, C.token)
    expect(empty.response.status).toBe(200)
    expect(empty.body).toEqual({ items: [], nextOffset: null })
    expect(searched?.teamIds).toEqual([4])
  })

  it('by-id 读门 5 入口：非成员 403', async () => {
    await expectByidDenied(C.token, 1, 1, A.id)
    await expectByidDenied(B.token, 2, 2, A.id)
  })

  it('不存在沿原 handler：404 / getEvents 空', async () => {
    expect((await rpc('repo/get', { id: 999 }, A.token)).response.status).toBe(404)
    expect((await rpc('repo/setPinned', { id: 999, pinned: true }, A.token)).response.status).toBe(
      404,
    )
    expect((await rpc('task/get', { id: 999 }, A.token)).response.status).toBe(404)
    expect((await rpc('task/setOwner', { id: 999, userId: A.id }, A.token)).response.status).toBe(
      404,
    )
    expect((await rpc('task/getEvents', { taskId: 999 }, A.token)).body).toEqual({ items: [] })
  })

  it('可见集缓存：外部 SQL 加成员 TTL 内不生效，清缓存后生效', async () => {
    expect((await rpc('repo/get', { id: 1 }, C.token)).response.status).toBe(403)
    await target.client.query(
      'INSERT INTO "teamMembers" ("teamId","userId","role","createdAt","updatedAt") VALUES ((SELECT "teamId" FROM "repos" WHERE "id"=1),$1,$2,1,1)',
      [C.id, 'member'],
    )
    expect((await rpc('repo/get', { id: 1 }, C.token)).response.status).toBe(403)
    clearRepoVisibilityCache()
    expect((await rpc('repo/get', { id: 1 }, C.token)).response.status).toBe(200)
  })
})

describe('repo per-user pinning', () => {
  it('置顶为库级：所有可见成员 list/get 带同一 pinnedAt，取消后为 null', async () => {
    const pinned = await rpc('repo/setPinned', { id: 1, pinned: true }, A.token)
    expect(pinned.response.status).toBe(200)
    expect(typeof pinned.body.pinnedAt).toBe('number')

    const aList = (await rpc('repo/list', {}, A.token)).body.items as Array<{
      id: number
      pinnedAt: number | null
    }>
    expect(aList.find((row) => row.id === 1)?.pinnedAt).toBe(pinned.body.pinnedAt)
    expect((await rpc('repo/get', { id: 1 }, A.token)).body.pinnedAt).toBe(pinned.body.pinnedAt)

    const bList = (await rpc('repo/list', {}, B.token)).body.items as Array<{
      id: number
      pinnedAt: number | null
    }>
    expect(bList.find((row) => row.id === 1)?.pinnedAt).toBe(pinned.body.pinnedAt)
    expect((await rpc('repo/get', { id: 1 }, B.token)).body.pinnedAt).toBe(pinned.body.pinnedAt)

    const unpinned = await rpc('repo/setPinned', { id: 1, pinned: false }, A.token)
    expect(unpinned.response.status).toBe(200)
    expect(unpinned.body.pinnedAt).toBeNull()
    expect((await rpc('repo/get', { id: 1 }, A.token)).body.pinnedAt).toBeNull()
  })

  it('同值重复置顶不刷新时间（仅状态变化才写入）', async () => {
    const first = await rpc('repo/setPinned', { id: 1, pinned: true }, A.token)
    const at = first.body.pinnedAt as number
    const second = await rpc('repo/setPinned', { id: 1, pinned: true }, A.token)
    expect(second.body.pinnedAt).toBe(at)
    const row = await target.one<{ pinnedAt: string }>(
      'SELECT "pinnedAt" FROM "repos" WHERE "id" = $1',
      [1],
    )
    expect(Number(row?.pinnedAt)).toBe(at)
  })
})

describe('repo canGovern projection', () => {
  it('owner/成员/陌生人/超管 矩阵 + create/update/get/list 一致', async () => {
    const created = await rpc(
      'repo/create',
      {
        teamId: 1,
        name: 'can-govern',
        repoType: 'git',
        gitUrl: 'https://example.test/can-govern.git',
      },
      A.token,
    )
    expect(created.response.status).toBe(200)
    expect(created.body.canGovern).toBe(true)

    const updated = await rpc('repo/update', { id: created.body.id, description: 'x' }, A.token)
    expect(updated.response.status).toBe(200)
    expect(updated.body.canGovern).toBe(true)

    // owner A 对 repo1 / repo2 都是负责人
    expect((await rpc('repo/get', { id: 1 }, A.token)).body.canGovern).toBe(true)
    expect((await rpc('repo/get', { id: 2 }, A.token)).body.canGovern).toBe(true)

    // 成员 B：可读 repo1、canManage=true、canGovern=false；repo2 不可读 403
    const bDetail = await rpc('repo/get', { id: 1 }, B.token)
    expect(bDetail.response.status).toBe(200)
    expect(bDetail.body.canManage).toBe(true)
    expect(bDetail.body.canGovern).toBe(false)
    expect((await rpc('repo/get', { id: 2 }, B.token)).response.status).toBe(403)

    // 成员可以编辑/创建团队代码库；改归属仍是负责人治理动作。
    const bUpdate = await rpc('repo/update', { id: 1, description: 'member edit' }, B.token)
    expect(bUpdate.response.status).toBe(200)
    const bCreate = await rpc(
      'repo/create',
      {
        teamId: 1,
        name: 'member-created',
        repoType: 'git',
        gitUrl: 'https://example.test/member-created.git',
      },
      B.token,
    )
    expect(bCreate.response.status).toBe(200)
    expect((await rpc('repo/update', { id: 1, teamId: 100 }, B.token)).response.status).toBe(403)

    // 陌生人 C 不可读
    expect((await rpc('repo/get', { id: 1 }, C.token)).response.status).toBe(403)

    // 超管 S
    expect((await rpc('repo/get', { id: 1 }, S.token)).body.canGovern).toBe(true)

    const list = (await rpc('repo/list', {}, A.token)).body.items as Array<{
      id: number
      canGovern: boolean
    }>
    expect(list.find((row) => row.id === 1)?.canGovern).toBe(true)
    expect(list.find((row) => row.id === 2)?.canGovern).toBe(true)
  })
})

describe('repo DTO shape', () => {
  it('get/list/create/update 响应不含 visibility 键', async () => {
    const created = await rpc(
      'repo/create',
      {
        teamId: 1,
        name: 'dto-shape',
        repoType: 'git',
        gitUrl: 'https://example.test/dto-shape.git',
      },
      A.token,
    )
    expect(created.response.status).toBe(200)
    expect('visibility' in created.body).toBe(false)

    const updated = await rpc('repo/update', { id: created.body.id, description: 'y' }, A.token)
    expect(updated.response.status).toBe(200)
    expect('visibility' in updated.body).toBe(false)

    const detail = await rpc('repo/get', { id: 1 }, A.token)
    expect(detail.response.status).toBe(200)
    expect('visibility' in detail.body).toBe(false)

    const list = await rpc('repo/list', {}, A.token)
    for (const item of list.body.items as Array<Record<string, unknown>>) {
      expect('visibility' in item).toBe(false)
    }
  })
})

describe('repo gitea fields', () => {
  it('returns giteaRepoName / giteaSyncError and keeps builtin rows readable', async () => {
    await db.orm.insert(repos).values({
      id: 300,
      teamId: 1,
      name: 'Builtin row',
      repoType: 'builtin_gitea',
      gitUrl: 'https://gitea.test/beecodeai/builtin-row-300.git',
      branch: 'main',
      giteaRepoId: 300,
      giteaRepoName: 'builtin-row-300',
      giteaSyncError: '改名失败',
      createdAt: 1,
      updatedAt: 1,
    })
    clearRepoVisibilityCache()

    const detail = await rpc('repo/get', { id: 300 }, A.token)
    expect(detail.response.status).toBe(200)
    expect(detail.body).toMatchObject({
      repoType: 'builtin_gitea',
      giteaRepoName: 'builtin-row-300',
      giteaSyncError: '改名失败',
    })

    const list = await rpc('repo/list', {}, A.token)
    expect(
      (list.body.items as Array<Record<string, unknown>>).find((item) => item.id === 300),
    ).toMatchObject({
      repoType: 'builtin_gitea',
      giteaRepoName: 'builtin-row-300',
      giteaSyncError: '改名失败',
    })

    const git = await rpc('repo/get', { id: 1 }, A.token)
    expect(git.body).toMatchObject({ giteaRepoName: null, giteaSyncError: null })
  })
})
