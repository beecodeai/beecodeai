import { createServer, type Server } from 'node:http'
import { eq } from 'drizzle-orm'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { buildApp } from '../../src/app-builder.js'
import type { ServerDatabase } from '../../src/db/database.js'
import { attachments, repos, taskEvents, tasks, teams } from '../../src/db/schema.js'
import { createServerDependencies, type ServerDependencies } from '../../src/dependencies.js'
import { toNodeHandler } from '../../src/http-bridge.js'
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

async function seedUser(label: string) {
  const token = await seedHumanSession(db, label)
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
  target = await openTestDatabase('team_delete')
  db = target.database
  A = await seedUser('team-delete-owner')

  await db.orm.insert(teams).values([
    { id: 100, ownerUserId: A.id, name: 'only-deleted-repos', createdAt: 1, updatedAt: 1 },
    { id: 101, ownerUserId: A.id, name: 'has-live-repo', createdAt: 1, updatedAt: 1 },
  ])
  await db.orm.insert(repos).values([
    {
      id: 10,
      teamId: 100,
      name: 'dead repo #10',
      repoType: 'git',
      gitUrl: 'git@example/dead.git',
      deletedAt: 1,
      createdAt: 1,
      updatedAt: 1,
    },
    {
      id: 12,
      teamId: 101,
      name: 'live repo',
      repoType: 'git',
      gitUrl: 'git@example/live.git',
      createdAt: 1,
      updatedAt: 1,
    },
    {
      id: 13,
      teamId: 101,
      name: 'dead repo #13',
      repoType: 'git',
      gitUrl: 'git@example/dead2.git',
      deletedAt: 1,
      createdAt: 1,
      updatedAt: 1,
    },
  ])
  await db.orm.insert(tasks).values([
    {
      id: 20,
      repoId: 10,
      teamId: 100,
      title: 'closed in dead repo',
      status: 'closed',
      createdAt: 1,
      updatedAt: 1,
    },
    {
      id: 21,
      repoId: 10,
      teamId: 100,
      title: 'another closed in dead repo',
      status: 'closed',
      createdAt: 1,
      updatedAt: 1,
    },
    {
      id: 22,
      repoId: 12,
      teamId: 101,
      title: 'open in live repo',
      status: 'open',
      createdAt: 1,
      updatedAt: 1,
    },
    {
      id: 23,
      repoId: 12,
      teamId: 101,
      title: 'closed in live repo',
      status: 'closed',
      createdAt: 1,
      updatedAt: 1,
    },
    {
      id: 24,
      repoId: 13,
      teamId: 101,
      title: 'open in dead repo',
      status: 'open',
      createdAt: 1,
      updatedAt: 1,
    },
    {
      id: 25,
      repoId: 13,
      teamId: 101,
      title: 'closed in dead repo 2',
      status: 'closed',
      createdAt: 1,
      updatedAt: 1,
    },
  ])
  await db.orm.insert(taskEvents).values([
    {
      id: 30,
      taskId: 20,
      type: 'comment',
      authorType: 'system',
      content: 'kept event',
      createdAt: 1,
    },
  ])
  await db.orm.insert(attachments).values([
    {
      id: 40,
      taskId: 20,
      createdByUserId: A.id,
      filename: 'kept.txt',
      extension: 'txt',
      sizeBytes: 3,
      createdAt: 1,
    },
  ])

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
})

afterEach(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()))
  await deps.coordinator.stop()
  await target.cleanup()
})

async function teamItems() {
  const res = await rpc('team/list', {}, A.token)
  return new Map(
    (res.body.items as Array<Record<string, unknown>>).map((row) => [Number(row.id), row]),
  )
}

describe('team delete ignores tasks in soft-deleted repos', () => {
  it('团队计数只数未软删库里的任务', async () => {
    const items = await teamItems()
    expect(items.get(100)).toMatchObject({ repoCount: 0, openTaskCount: 0 })
    expect(items.get(101)).toMatchObject({ repoCount: 1, openTaskCount: 1 })

    const detail100 = await rpc('team/get', { id: 100 }, A.token)
    expect(detail100.response.status).toBe(200)
    expect(detail100.body).toMatchObject({ repoCount: 0, openTaskCount: 0, taskCount: 0 })

    const detail101 = await rpc('team/get', { id: 101 }, A.token)
    expect(detail101.body).toMatchObject({ repoCount: 1, openTaskCount: 1, taskCount: 2 })
  })

  it('只有软删库：团队可删，任务/事件/附件保留', async () => {
    const res = await rpc('team/delete', { id: 100 }, A.token)
    expect(res.response.status).toBe(200)
    expect(res.body).toEqual({ deleted: true, giteaSyncError: null })

    const teamRow = await target.one<{ deletedAt: string | null }>(
      'SELECT "deletedAt" FROM teams WHERE id = 100',
    )
    expect(teamRow?.deletedAt).not.toBeNull()

    const kept = await target.one<{
      tasks: number
      events: number
      attachments: number
      repos: number
    }>(`
      SELECT
        (SELECT count(*)::int FROM tasks WHERE "teamId" = 100) AS tasks,
        (SELECT count(*)::int FROM "taskEvents" WHERE "taskId" IN (20, 21)) AS events,
        (SELECT count(*)::int FROM attachments WHERE "taskId" = 20) AS attachments,
        (SELECT count(*)::int FROM repos WHERE "teamId" = 100) AS repos
    `)
    expect(kept).toEqual({ tasks: 2, events: 1, attachments: 1, repos: 1 })

    expect((await rpc('team/get', { id: 100 }, A.token)).response.status).toBe(404)
    expect((await rpc('task/get', { id: 20 }, A.token)).response.status).toBe(404)
  })

  it('删除团队时级联软删多个团队凭证，读侧不再展示', async () => {
    const credentialIds: number[] = []
    for (const name of ['team-cred-a', 'team-cred-b']) {
      const created = await rpc('credential/create', { scope: 'team', teamId: 100, name }, A.token)
      expect(created.response.status).toBe(200)
      const credentialId = Number(created.body.id)
      credentialIds.push(credentialId)
      const authorized = await rpc(
        'task/authorizeCredential',
        { taskId: 22, credentialId },
        A.token,
      )
      expect(authorized.response.status).toBe(200)
    }

    const deleted = await rpc('team/delete', { id: 100 }, A.token)
    expect(deleted.response.status).toBe(200)

    const credentialRows = await target.query<{
      id: number
      deletedAt: number | null
      envText: string
    }>('SELECT "id","deletedAt","envText" FROM "credentials" WHERE "id" = ANY($1::int[])', [
      credentialIds,
    ])
    expect(credentialRows).toHaveLength(2)
    for (const row of credentialRows) {
      expect(Number(row.deletedAt)).toBeGreaterThan(0)
      expect(row.envText).toBe('')
    }
    const taskRow = await target.one<{ credentialIds: number[] }>(
      'SELECT "credentialIds" FROM "tasks" WHERE "id"=22',
    )
    // 故意不回写：任务卡/daemon 按读侧过滤，存储层保留 id。
    expect(taskRow?.credentialIds).toEqual(expect.arrayContaining(credentialIds))
    for (const credentialId of credentialIds)
      expect((await rpc('credential/get', { id: credentialId }, A.token)).response.status).toBe(404)
    expect((await rpc('task/getCredentials', { id: 22 }, A.token)).body.items).toEqual([])
  })

  it('有活库：仍然返回 TeamHasRepos', async () => {
    const res = await rpc('team/delete', { id: 101 }, A.token)
    expect(res.response.status).toBe(409)
    expect(res.body.code).toBe('TeamHasRepos')
    expect(res.body.data).toMatchObject({ repoCount: 1 })
    expect((await rpc('team/get', { id: 101 }, A.token)).response.status).toBe(200)
  })

  it('凭证任务数只数未软删库里的未关闭任务', async () => {
    const created = await rpc(
      'credential/create',
      { scope: 'team', teamId: 101, name: 'legacy-credential' },
      A.token,
    )
    expect(created.response.status).toBe(200)
    const credentialId = Number(created.body.id)

    await db.orm
      .update(tasks)
      .set({ credentialIds: [credentialId] })
      .where(eq(tasks.id, 22))
    await db.orm
      .update(tasks)
      .set({ credentialIds: [credentialId] })
      .where(eq(tasks.id, 24))
    await db.orm
      .update(tasks)
      .set({ credentialIds: [credentialId] })
      .where(eq(tasks.id, 25))

    const list = await rpc('credential/list', {}, A.token)
    const item = (list.body.items as Array<Record<string, unknown>>).find(
      (row) => Number(row.id) === credentialId,
    )
    expect(item).toMatchObject({ taskCount: 1 })
  })
})
