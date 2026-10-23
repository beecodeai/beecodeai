import { mkdtempSync, rmSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { sql } from 'drizzle-orm'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { buildApp } from '../../src/app-builder.js'
import type { ServerDatabase } from '../../src/db/database.js'
import { computers, repos, sessions, tasks, teams } from '../../src/db/schema.js'
import { createServerDependencies, type ServerDependencies } from '../../src/dependencies.js'
import { toNodeHandler } from '../../src/http-bridge.js'
import { canUseRepo, clearRepoVisibilityCache } from '../../src/repo-visibility.js'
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
let D = { id: 0, token: '' }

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
  const response = await fetch(`${base}/api/${method}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...(token ? humanHeaders(token) : {}) },
    body: JSON.stringify(params),
  })
  return { response, body: (await response.json()) as Record<string, unknown> }
}

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), 'repo-softdelete-'))
  target = await openTestDatabase('repo_softdelete')
  db = target.database
  A = await seedUser('owner-a')
  B = await seedUser('member-b')
  C = await seedUser('stranger-c')
  S = await seedUser('superadmin-s', true)
  D = await seedUser('device-owner-d')
  await db.orm.insert(computers).values([
    { id: 1, ownerUserId: A.id, name: 'A device', createdAt: 1, updatedAt: 1 },
    { id: 2, ownerUserId: D.id, name: 'D device', createdAt: 1, updatedAt: 1 },
  ])
  await db.orm.execute(sql`UPDATE "teams" SET "ownerUserId"=${A.id} WHERE "id"=1`)
  await db.orm.insert(teams).values({
    id: 100,
    ownerUserId: A.id,
    name: 'soft-delete-team-2',
    createdAt: 1,
    updatedAt: 1,
  })
  await db.orm.insert(repos).values([
    {
      id: 1,
      teamId: 1,
      name: 'Repo one',
      repoType: 'git',
      gitUrl: 'git@example/one.git',
      createdAt: 1,
      updatedAt: 1,
    },
    {
      id: 2,
      teamId: 100,
      name: 'Repo two',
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
  await db.orm.insert(sessions).values([
    {
      id: 1,
      taskId: 1,
      agentId: 1,
      computerId: 1,
      desiredState: 'active',
      createdAt: 1,
      updatedAt: 1,
    },
    {
      id: 2,
      taskId: 1,
      agentId: 2,
      computerId: 2,
      desiredState: 'active',
      createdAt: 1,
      updatedAt: 1,
    },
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

const idsOf = (body: Record<string, unknown>) =>
  (body.items as Array<{ id: number }>).map((row) => Number(row.id))

describe('repo soft delete = physical delete (read entries)', () => {
  it('所有 actor（含超管、设备 owner）读不到已删库内容', async () => {
    await rpc('repo/delete', { id: 1 }, A.token)
    clearRepoVisibilityCache()
    const actors: Array<[string, string]> = [
      ['A', A.token],
      ['B', B.token],
      ['C', C.token],
      ['S', S.token],
      ['D', D.token],
    ]
    for (const [label, token] of actors) {
      expect((await rpc('repo/get', { id: 1 }, token)).response.status, `${label} repo/get`).toBe(
        404,
      )
      expect((await rpc('task/get', { id: 1 }, token)).response.status, `${label} task/get`).toBe(
        404,
      )
      expect(
        (await rpc('session/get', { sessionId: 1 }, token)).response.status,
        `${label} session/get`,
      ).toBe(404)
      expect(idsOf((await rpc('repo/list', {}, token)).body), `${label} repo/list`).not.toContain(1)
      expect(
        idsOf((await rpc('task/list', { limit: 50 }, token)).body),
        `${label} task/list`,
      ).not.toContain(1)
      const sessionIds = idsOf((await rpc('session/list', { limit: 50 }, token)).body)
      expect(sessionIds, `${label} session/list`).not.toContain(1)
      expect(sessionIds, `${label} session/list device-owner`).not.toContain(2)
    }
  })

  it('已删库：canUseRepo false、task/close 404、task/update 404', async () => {
    await rpc('repo/delete', { id: 1 }, A.token)
    clearRepoVisibilityCache()
    expect(await canUseRepo(db.orm, { userId: A.id, isSuperAdmin: false }, 1)).toBe(false)
    expect((await rpc('task/close', { id: 1 }, A.token)).response.status).toBe(404)
    expect((await rpc('task/update', { id: 1, repoId: 2 }, A.token)).response.status).toBe(404)
    expect(
      (await rpc('task/setParent', { id: 1, parentTaskId: null }, A.token)).response.status,
    ).toBe(404)
  })

  it('repo/delete 提交后 publish 命中的成员 userId', async () => {
    const seen: number[][] = []
    const unsubscribe = deps.accessChanges.subscribe((userIds) => seen.push([...userIds]))
    await rpc('repo/delete', { id: 1 }, A.token)
    unsubscribe()
    expect(seen.some((userIds) => userIds.includes(A.id))).toBe(true)
    expect(seen.some((userIds) => userIds.includes(B.id))).toBe(true)
  })
})
