import { mkdtempSync, rmSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { buildApp } from '../../src/app-builder.js'
import type { ServerDatabase } from '../../src/db/database.js'
import { repos, tasks } from '../../src/db/schema.js'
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

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), 'repo-visibility-'))
  target = await openTestDatabase('repo_visibility')
  db = target.database
  A = await seedUser('owner-a')
  B = await seedUser('member-b')
  C = await seedUser('stranger-c')
  S = await seedUser('superadmin-s', true)
  await db.orm.insert(repos).values([
    {
      id: 1,
      ownerUserId: A.id,
      name: 'Private repo',
      repoType: 'git',
      gitUrl: 'git@example/private.git',
      visibility: 'private',
      createdAt: 1,
      updatedAt: 1,
    },
    {
      id: 2,
      name: 'Internal repo',
      repoType: 'git',
      gitUrl: 'git@example/internal.git',
      visibility: 'internal',
      createdAt: 1,
      updatedAt: 1,
    },
  ])
  await db.orm.insert(tasks).values([
    { id: 1, repoId: 1, title: 'Private task', status: 'open', createdAt: 1, updatedAt: 1 },
    { id: 2, repoId: 2, title: 'Internal task', status: 'open', createdAt: 1, updatedAt: 1 },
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
  await rpc('repo/addMember', { repoId: 1, userId: B.id }, A.token)
  clearRepoVisibilityCache()
})

afterEach(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()))
  await deps.coordinator.stop()
  await target.cleanup()
  rmSync(root, { recursive: true, force: true })
})

describe('repo read visibility (S2a v6.1)', () => {
  it('默认 internal：非成员可读 task/repo', async () => {
    expect((await rpc('repo/get', { id: 2 }, C.token)).response.status).toBe(200)
    expect((await rpc('task/get', { id: 2 }, C.token)).response.status).toBe(200)
    const repoNames = (
      (await rpc('repo/list', {}, C.token)).body.items as Array<{ id: number }>
    ).map((row) => row.id)
    expect(repoNames).toContain(2)
    const taskIds = ((await rpc('task/list', {}, C.token)).body.items as Array<{ id: number }>).map(
      (row) => row.id,
    )
    expect(taskIds).toContain(2)
  })

  it('private 库：6 入口越权 403 / 列表过滤', async () => {
    expect((await rpc('repo/get', { id: 1 }, C.token)).response.status).toBe(403)
    expect((await rpc('task/get', { id: 1 }, C.token)).response.status).toBe(403)
    expect((await rpc('task/getEvents', { taskId: 1 }, C.token)).response.status).toBe(403)
    const repoIds = ((await rpc('repo/list', {}, C.token)).body.items as Array<{ id: number }>).map(
      (row) => row.id,
    )
    expect(repoIds).not.toContain(1)
    const listed = await rpc('task/list', { limit: 50 }, C.token)
    expect((listed.body.items as Array<{ id: number }>).map((row) => row.id)).toEqual([2])
    expect(listed.body.total).toBe(1)
  })

  it('owner 与成员可见；private→internal 反向放行', async () => {
    expect((await rpc('task/get', { id: 1 }, A.token)).response.status).toBe(200)
    expect((await rpc('task/get', { id: 1 }, B.token)).response.status).toBe(200)
    await target.client.query("UPDATE repos SET visibility='internal' WHERE id=1")
    clearRepoVisibilityCache()
    expect((await rpc('task/get', { id: 1 }, C.token)).response.status).toBe(200)
  })

  it('不存在沿原 handler：repo/get 404、task/get 404、task/getEvents 空', async () => {
    expect((await rpc('repo/get', { id: 999 }, C.token)).response.status).toBe(404)
    expect((await rpc('task/get', { id: 999 }, C.token)).response.status).toBe(404)
    expect((await rpc('task/getEvents', { taskId: 999 }, C.token)).body).toEqual({ items: [] })
  })

  it('task/search：不存在 InvalidParams / 部分剔除 / 全不可见 403 / 可见集空直接空页', async () => {
    searched = undefined
    expect((await rpc('task/search', { query: 'x', repoIds: [1] }, C.token)).response.status).toBe(
      403,
    )
    searched = undefined
    expect(
      (await rpc('task/search', { query: 'x', repoIds: [1, 2] }, C.token)).response.status,
    ).toBe(200)
    expect(searched?.repoIds).toEqual([2])
    const missing = await rpc('task/search', { query: 'x', repoIds: [999] }, C.token)
    expect(missing.response.status).toBe(400)
    expect(missing.body.code).toBe('InvalidParams')
    searched = undefined
    await rpc('task/search', { query: 'x' }, C.token)
    expect(searched?.repoIds).toEqual([2])

    // 全部不可见：可见集为空 -> 直接空页，不调用 Meilisearch
    await target.client.query("UPDATE repos SET visibility='private' WHERE id=2")
    clearRepoVisibilityCache()
    searched = undefined
    const empty = await rpc('task/search', { query: 'x' }, C.token)
    expect(empty.response.status).toBe(200)
    expect(empty.body).toEqual({ items: [], nextOffset: null })
    expect(searched).toBeUndefined()
    expect((await rpc('task/search', { query: 'x', repoIds: [2] }, C.token)).response.status).toBe(
      403,
    )
  })

  it('可见集缓存：外部 SQL 改动 TTL 内不生效，清缓存后生效', async () => {
    expect((await rpc('repo/get', { id: 1 }, C.token)).response.status).toBe(403)
    await target.client.query("UPDATE repos SET visibility='internal' WHERE id=1")
    expect((await rpc('repo/get', { id: 1 }, C.token)).response.status).toBe(403)
    clearRepoVisibilityCache()
    expect((await rpc('repo/get', { id: 1 }, C.token)).response.status).toBe(200)
  })
})

describe('repo per-user pinning (S2b)', () => {
  it('置顶 per-user：仅本人 list/get 带 pinnedAt，取消后为 null', async () => {
    const pinned = await rpc('repo/setPinned', { id: 2, pinned: true }, A.token)
    expect(pinned.response.status).toBe(200)
    expect(typeof pinned.body.pinnedAt).toBe('number')

    const aList = (await rpc('repo/list', {}, A.token)).body.items as Array<{
      id: number
      pinnedAt: number | null
    }>
    expect(aList.find((row) => row.id === 2)?.pinnedAt).toBe(pinned.body.pinnedAt)
    expect((await rpc('repo/get', { id: 2 }, A.token)).body.pinnedAt).toBe(pinned.body.pinnedAt)

    // B 未被影响（per-user）
    const bList = (await rpc('repo/list', {}, B.token)).body.items as Array<{
      id: number
      pinnedAt: number | null
    }>
    expect(bList.find((row) => row.id === 2)?.pinnedAt).toBeNull()
    expect((await rpc('repo/get', { id: 2 }, B.token)).body.pinnedAt).toBeNull()

    const unpinned = await rpc('repo/setPinned', { id: 2, pinned: false }, A.token)
    expect(unpinned.response.status).toBe(200)
    expect(unpinned.body.pinnedAt).toBeNull()
    expect((await rpc('repo/get', { id: 2 }, A.token)).body.pinnedAt).toBeNull()
  })

  it('同值重复置顶不刷新时间（仅状态变化才写入）', async () => {
    const first = await rpc('repo/setPinned', { id: 2, pinned: true }, A.token)
    const at = first.body.pinnedAt as number
    const second = await rpc('repo/setPinned', { id: 2, pinned: true }, A.token)
    expect(second.body.pinnedAt).toBe(at)
    const row = await target.one<{ pinnedAt: string }>(
      'SELECT "pinnedAt" FROM "repoUserPrefs" WHERE "userId" = $1 AND "repoId" = $2',
      [A.id, 2],
    )
    expect(Number(row?.pinnedAt)).toBe(at)
  })

  it('读权限：private 非成员 403、不存在 404', async () => {
    expect((await rpc('repo/setPinned', { id: 1, pinned: true }, C.token)).response.status).toBe(
      403,
    )
    expect((await rpc('repo/setPinned', { id: 999, pinned: true }, A.token)).response.status).toBe(
      404,
    )
  })
})

describe('repo visibility write (S2g)', () => {
  it('超管切换 internal 库：repo/task 入口即时生效', async () => {
    const toPrivate = await rpc('repo/setVisibility', { id: 2, visibility: 'private' }, S.token)
    expect(toPrivate.response.status).toBe(200)
    expect(toPrivate.body.visibility).toBe('private')
    expect(toPrivate.body.canGovern).toBe(true)

    expect((await rpc('repo/get', { id: 2 }, C.token)).response.status).toBe(403)
    const cRepos = ((await rpc('repo/list', {}, C.token)).body.items as Array<{ id: number }>).map(
      (row) => row.id,
    )
    expect(cRepos).not.toContain(2)
    expect((await rpc('task/get', { id: 2 }, C.token)).response.status).toBe(403)
    const cTasks = (
      (await rpc('task/list', { limit: 50 }, C.token)).body.items as Array<{ id: number }>
    ).map((row) => row.id)
    expect(cTasks).not.toContain(2)

    const back = await rpc('repo/setVisibility', { id: 2, visibility: 'internal' }, S.token)
    expect(back.response.status).toBe(200)
    expect(back.body.visibility).toBe('internal')
    expect((await rpc('repo/get', { id: 2 }, C.token)).response.status).toBe(200)
  })

  it('非超管 owner 可切自己的库；同库成员/陌生人 403；不存在 404', async () => {
    const created = await rpc('repo/create', { name: 'vis-owner-repo', repoType: 'empty' }, A.token)
    expect(created.response.status).toBe(200)
    const rid = created.body.id as number
    // 把 B 加为 rid 的成员：B 可读/可管理该库，但不是负责人
    expect(
      (await rpc('repo/addMember', { repoId: rid, userId: B.id }, A.token)).response.status,
    ).toBe(200)

    const toPrivate = await rpc('repo/setVisibility', { id: rid, visibility: 'private' }, A.token)
    expect(toPrivate.response.status).toBe(200)
    expect(toPrivate.body.visibility).toBe('private')
    expect(toPrivate.body.canGovern).toBe(true)

    // 同库成员 B：canManage=true、canGovern=false；改可见性仍 403（变异 requireGovernRepo->requireManageRepo 必须转红）
    const bDetail = await rpc('repo/get', { id: rid }, B.token)
    expect(bDetail.response.status).toBe(200)
    expect(bDetail.body.canManage).toBe(true)
    expect(bDetail.body.canGovern).toBe(false)
    expect(
      (await rpc('repo/setVisibility', { id: rid, visibility: 'internal' }, B.token)).response
        .status,
    ).toBe(403)
    expect(
      (await rpc('repo/setVisibility', { id: rid, visibility: 'internal' }, C.token)).response
        .status,
    ).toBe(403)
    expect(
      (await rpc('repo/setVisibility', { id: 999, visibility: 'private' }, A.token)).response
        .status,
    ).toBe(404)

    const back = await rpc('repo/setVisibility', { id: rid, visibility: 'internal' }, A.token)
    expect(back.response.status).toBe(200)
  })

  it('同值幂等 200；canGovern 在 create/update/get/list 一致', async () => {
    const created = await rpc('repo/create', { name: 'vis-can-govern', repoType: 'empty' }, A.token)
    expect(created.body.canGovern).toBe(true)
    const rid = created.body.id as number

    const updated = await rpc('repo/update', { id: rid, description: 'x' }, A.token)
    expect(updated.body.canGovern).toBe(true)

    expect(
      (await rpc('repo/setVisibility', { id: rid, visibility: 'internal' }, A.token)).response
        .status,
    ).toBe(200)
    const again = await rpc('repo/setVisibility', { id: rid, visibility: 'internal' }, A.token)
    expect(again.response.status).toBe(200)
    expect(again.body.visibility).toBe('internal')

    expect((await rpc('repo/get', { id: rid }, A.token)).body.canGovern).toBe(true)
    expect((await rpc('repo/get', { id: 2 }, A.token)).body.canGovern).toBe(false)
    expect((await rpc('repo/get', { id: 2 }, C.token)).body.canGovern).toBe(false)
    expect((await rpc('repo/get', { id: 1 }, S.token)).body.canGovern).toBe(true)

    const list = (await rpc('repo/list', {}, A.token)).body.items as Array<{
      id: number
      canGovern: boolean
    }>
    expect(list.find((row) => row.id === rid)?.canGovern).toBe(true)
    expect(list.find((row) => row.id === 2)?.canGovern).toBe(false)
  })
})
