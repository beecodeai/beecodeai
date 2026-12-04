import { mkdtempSync, rmSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { buildApp } from '../../src/app-builder.js'
import { CommittedChangePublisher } from '../../src/committed-changes.js'
import type { ServerDatabase } from '../../src/db/database.js'
import { repos } from '../../src/db/schema.js'
import { createServerDependencies, type ServerDependencies } from '../../src/dependencies.js'
import { GlobalEventPublisher } from '../../src/global-events.js'
import { toNodeHandler } from '../../src/http-bridge.js'
import { clearRepoVisibilityCache } from '../../src/repo-visibility.js'
import { createRouter } from '../../src/router-setup.js'
import { Scheduler } from '../../src/scheduler.js'
import type { SearchSystem } from '../../src/search/search-service.js'
import { TaskEventPublisher } from '../../src/task-event-publisher.js'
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
let S = { id: 0, token: '' }

const search: SearchSystem = {
  configured: true,
  start: async () => undefined,
  stop: async () => undefined,
  async search() {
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
  const response = await fetch(base + '/api/' + method, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...(token ? humanHeaders(token) : {}) },
    body: JSON.stringify(params),
  })
  return { response, body: (await response.json()) as Record<string, unknown> }
}

interface RepoListRow {
  id: number
  pinnedAt: number | null
  archivedAt: number | null
}

async function repoList(): Promise<RepoListRow[]> {
  return (await rpc('repo/list', {}, A.token)).body.items as RepoListRow[]
}

async function taskCount(repoId: number) {
  const row = await target.one<{ count: number }>(
    'SELECT count(*)::int AS count FROM tasks WHERE "repoId"=$1',
    [repoId],
  )
  return row?.count ?? 0
}

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), 'repo-archive-'))
  target = await openTestDatabase('repo_archive')
  db = target.database
  A = await seedUser('owner-a')
  B = await seedUser('member-b')
  S = await seedUser('superadmin-s', true)
  await target.client.query('UPDATE "teams" SET "ownerUserId"=$1 WHERE "id"=1', [A.id])
  await db.orm.insert(repos).values([
    {
      id: 1,
      teamId: 1,
      name: 'alpha',
      repoType: 'git',
      gitUrl: 'git@example/alpha.git',
      createdAt: 1,
      updatedAt: 1,
    },
    {
      id: 2,
      teamId: 1,
      name: 'beta',
      repoType: 'git',
      gitUrl: 'git@example/beta.git',
      pinnedAt: 5000,
      createdAt: 1,
      updatedAt: 1,
    },
    {
      id: 3,
      teamId: 1,
      name: 'gamma',
      repoType: 'git',
      gitUrl: 'git@example/gamma.git',
      createdAt: 1,
      updatedAt: 1,
    },
    {
      id: 4,
      teamId: 1,
      name: 'delta',
      repoType: 'git',
      gitUrl: 'git@example/delta.git',
      pinnedAt: 9000,
      createdAt: 1,
      updatedAt: 1,
    },
  ])
  // 重复任务必须有 1—2 个默认智能体，归档调度用例才走得到「前移 nextRunAt」。
  await target.client.query(
    'INSERT INTO "agents" ("id","name","computerId","runtimeType","createdAt","updatedAt") VALUES (1,$$A$$,1,$$claude$$,1,1)',
  )
  // 任务 1：alpha 上，用于换库负例和「已在归档库上的任务」；任务 2/3：gamma 上的重复任务。
  await target.client.query(
    'INSERT INTO "tasks" ("id","repoId","teamId","title","status","createdAt","updatedAt") VALUES (1,1,1,\'alpha task\',\'open\',1,1)',
  )
  await target.client.query(
    'INSERT INTO "tasks" ("id","repoId","teamId","title","status","isRecurring","recurrenceRule","dtstart","nextRunAt","recurringAgentIds","createdAt","updatedAt") VALUES (2,3,1,\'gamma recurring\',\'open\',true,\'FREQ=DAILY;INTERVAL=1\',1000,$1,\'[1]\'::jsonb,1,1)',
    [Date.now() - 1000],
  )
  await target.client.query(
    'INSERT INTO "tasks" ("id","repoId","teamId","title","status","isRecurring","recurrenceRule","dtstart","nextRunAt","recurringAgentIds","createdAt","updatedAt") VALUES (3,3,1,\'gamma chain\',\'open\',true,\'FREQ=DAILY;INTERVAL=1\',1000,NULL,\'[1]\'::jsonb,1,1)',
  )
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
  base = 'http://127.0.0.1:' + address.port
  await rpc('team/addMember', { teamId: 1, userId: B.id }, A.token)
  clearRepoVisibilityCache()
})

afterEach(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()))
  await deps.coordinator.stop()
  await target.cleanup()
  rmSync(root, { recursive: true, force: true })
})

describe('repo archive', () => {
  it('owner 可归档；归档返回 archivedAt 并清空置顶', async () => {
    const archived = await rpc('repo/setArchived', { id: 4, archived: true }, A.token)
    expect(archived.response.status).toBe(200)
    expect(typeof archived.body.archivedAt).toBe('number')
    expect(archived.body.pinnedAt).toBe(null)

    const row = (await repoList()).find((repo) => repo.id === 4)
    expect(row?.archivedAt).not.toBe(null)
    expect(row?.pinnedAt).toBe(null)
  })

  it('列表：未归档在前（置顶优先 → 名称），归档排最后；恢复后回到未归档区', async () => {
    await rpc('repo/setArchived', { id: 3, archived: true }, A.token)
    await rpc('repo/setArchived', { id: 4, archived: true }, A.token)
    // 归档区内部按名称：delta(4) 在 gamma(3) 之前
    expect((await repoList()).map((repo) => repo.id)).toEqual([2, 1, 4, 3])

    await rpc('repo/setArchived', { id: 3, archived: false }, A.token)
    expect((await repoList()).map((repo) => repo.id)).toEqual([2, 1, 3, 4])
    const restored = (await repoList()).find((repo) => repo.id === 3)
    expect(restored?.archivedAt).toBe(null)
    expect(restored?.pinnedAt).toBe(null)
  })

  it('只有团队负责人或超管能归档，普通成员 403', async () => {
    const denied = await rpc('repo/setArchived', { id: 1, archived: true }, B.token)
    expect(denied.response.status).toBe(403)
    expect(denied.body.code).toBe('PermissionDenied')

    const bySuperAdmin = await rpc('repo/setArchived', { id: 1, archived: true }, S.token)
    expect(bySuperAdmin.response.status).toBe(200)
  })

  it('归档库拒绝新建任务（RepoArchived），未归档库照常', async () => {
    await rpc('repo/setArchived', { id: 3, archived: true }, A.token)
    const rejected = await rpc('task/create', { repoId: 3, title: 'nope' }, A.token)
    expect(rejected.response.status).toBe(409)
    expect(rejected.body.code).toBe('RepoArchived')

    const created = await rpc('task/create', { repoId: 1, title: 'ok' }, A.token)
    expect(created.response.status).toBe(200)
  })

  it('任务已在归档库上：改标题照常成功；换到归档库被拒', async () => {
    await rpc('repo/setArchived', { id: 3, archived: true }, A.token)
    const renamed = await rpc('task/update', { id: 3, title: 'renamed' }, A.token)
    expect(renamed.response.status).toBe(200)

    const moved = await rpc('task/update', { id: 1, repoId: 3 }, A.token)
    expect(moved.response.status).toBe(409)
    expect(moved.body.code).toBe('RepoArchived')
  })

  it('重复任务：归档库到期不再产生新实例，只前移 nextRunAt', async () => {
    await rpc('repo/setArchived', { id: 3, archived: true }, A.token)
    const before = await taskCount(3)
    const committedChanges = new CommittedChangePublisher(
      new GlobalEventPublisher(),
      new TaskEventPublisher(),
    )
    const scheduler = new Scheduler(db.orm, {
      wakeTask: () => undefined,
      enqueueTask: () => undefined,
      autoFollowUpMs: 60_000,
      committedChanges,
    })
    await scheduler.tick()
    expect(await taskCount(3)).toBe(before)
    const row = await target.one<{ nextRunAt: string | null }>(
      'SELECT "nextRunAt" FROM tasks WHERE id=2',
    )
    expect(Number(row?.nextRunAt)).toBeGreaterThan(Date.now())
  })

  it('重复任务：归档库上关闭实例不再链式创建', async () => {
    await rpc('repo/setArchived', { id: 3, archived: true }, A.token)
    const before = await taskCount(3)
    const closed = await rpc('task/close', { id: 3 }, A.token)
    expect(closed.response.status).toBe(200)
    expect(closed.body.status).toBe('closed')
    expect(await target.one('SELECT "isRecurring","nextRunAt" FROM "tasks" WHERE "id"=3')).toEqual({
      isRecurring: false,
      nextRunAt: null,
    })
    expect(await taskCount(3)).toBe(before)
  })

  it('手动触发归档库的重复任务：明确报 RepoArchived', async () => {
    await rpc('repo/setArchived', { id: 3, archived: true }, A.token)
    const triggered = await rpc('task/trigger', { id: 2 }, A.token)
    expect(triggered.response.status).toBe(409)
    expect(triggered.body.code).toBe('RepoArchived')
  })
})
