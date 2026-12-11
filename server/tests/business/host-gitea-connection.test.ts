import { createServer, type Server } from 'node:http'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { buildApp } from '../../src/app-builder.js'
import { repos, teamMembers, teams } from '../../src/db/schema.js'
import { createServerDependencies, type ServerDependencies } from '../../src/dependencies.js'
import { awaitPushMirrorSyncs } from '../../src/gitea-push-mirror-sync.js'
import { createRouter } from '../../src/router-setup.js'
import { createTestDaemonTransport } from '../fixtures/daemon-transport.js'
import { FakeGitea, type FakeGiteaRepo } from '../fixtures/fake-gitea.js'
import { humanHeaders, seedHumanSession } from '../fixtures/human-session.js'
import { type OpenTestDatabase, openTestDatabase } from '../fixtures/postgres.js'

/**
 * 代码同步（Gitea 网络动作）与数据库连接的验收。
 *
 * 主机版只有一个数据库连接：任何事务跨越 Gitea 的网络请求都会把连接占住，
 * 期间所有请求都会等到 10s 连接超时才失败。这里按主机版形态（池上限 1）验收：
 *
 * 1. Gitea 慢时，并发普通请求必须立刻返回（数据库连接没被占住）。
 * 2. 删代码库/删团队仍是 fail-closed：先停代码同步，停失败就不删。
 * 3. 并发「加镜像」与「删库」由同一把代码同步锁串行，最终不残留镜像。
 */
const KEYS = {
  url: 'BEECODEAI_SERVER_GITEA_URL',
  token: 'BEECODEAI_SERVER_GITEA_SERVICE_TOKEN',
  org: 'BEECODEAI_SERVER_GITEA_ORG',
} as const
const SERVICE_TOKEN = 'gitea-service-token-host-single-connection'
const URL_A = 'https://github.com/acme/backup.git'

type FakeServer = { url: string; close: () => Promise<void> }
type RpcResult = { status: number; body: Record<string, unknown> }

let app: ReturnType<typeof buildApp>
let target: OpenTestDatabase
let deps: ServerDependencies
let fake: FakeGitea
let gitea: FakeServer
let ownerToken = ''
let teamId = 0
let ownerId = 0
const savedEnv = new Map<string, string | undefined>()

function setConfigEnv(url: string | undefined): void {
  const values: Record<keyof typeof KEYS, string | undefined> = {
    url,
    token: SERVICE_TOKEN,
    org: 'beecodeai',
  }
  for (const key of Object.keys(KEYS) as Array<keyof typeof KEYS>) {
    const value = values[key]
    if (value === undefined) delete process.env[KEYS[key]]
    else process.env[KEYS[key]] = value
  }
}

async function startFakeServer(): Promise<FakeServer> {
  const server: Server = createServer(async (req, res) => {
    const chunks: Buffer[] = []
    for await (const chunk of req) chunks.push(chunk as Buffer)
    const response = await fake.fetch(new URL(req.url ?? '/', 'http://127.0.0.1'), {
      method: req.method,
      body: Buffer.concat(chunks).toString('utf8'),
    })
    res.statusCode = response.status
    res.setHeader('content-type', response.headers.get('content-type') ?? 'application/json')
    res.end(await response.text())
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('missing fake gitea address')
  return {
    url: `http://127.0.0.1:${address.port}`,
    close: async () => {
      server.closeAllConnections()
      await new Promise<void>((resolve) => server.close(() => resolve()))
    },
  }
}

async function rpc(method: string, params: unknown = {}): Promise<RpcResult> {
  const response = await app.request(`/api/${method}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...humanHeaders(ownerToken) },
    body: JSON.stringify(params),
  })
  return { status: response.status, body: (await response.json()) as Record<string, unknown> }
}

async function createBuiltinRepo(name: string): Promise<{ id: number; giteaRepo: FakeGiteaRepo }> {
  const { status, body } = await rpc('repo/create', { teamId, name, repoType: 'builtin_gitea' })
  expect(status, JSON.stringify(body)).toBe(200)
  const giteaRepoName = String(body.giteaRepoName)
  const giteaRepo = [...fake.repos.values()].find((repo) => repo.name === giteaRepoName)
  if (!giteaRepo) throw new Error('fake gitea repo missing')
  return { id: Number(body.id), giteaRepo }
}

async function addMirror(repoId: number) {
  const added = await rpc('repo/pushMirrorAdd', {
    repoId,
    url: URL_A,
    username: 'x-access-token',
    token: 'ghp_token',
  })
  expect(added.status).toBe(200)
  return added
}

beforeEach(async () => {
  fake = new FakeGitea()
  gitea = await startFakeServer()
  target = await openTestDatabase('host_gitea_connection', { poolMax: 1 })
  ownerToken = await seedHumanSession(target.database, 'host-gitea-owner')
  deps = createServerDependencies(target.database, {
    daemonTransport: createTestDaemonTransport(target.database),
    publicUrl: 'https://center.example.test',
  })
  app = buildApp({ deps, router: createRouter() })
  for (const key of Object.values(KEYS)) savedEnv.set(key, process.env[key])
  setConfigEnv(gitea.url)

  const [owner] = await target.query<{ id: number }>(
    'SELECT "id"::int AS "id" FROM "users" ORDER BY "id" ASC LIMIT 1',
  )
  if (!owner) throw new Error('missing test user')
  ownerId = Number(owner.id)
  const now = Date.now()
  const [team] = await target.database.orm
    .insert(teams)
    .values({
      ownerUserId: ownerId,
      name: '主机版团队',
      description: null,
      createdAt: now,
      updatedAt: now,
    })
    .returning({ id: teams.id })
  if (!team) throw new Error('team insert failed')
  teamId = Number(team.id)
  await target.database.orm
    .insert(teamMembers)
    .values({ teamId, userId: ownerId, createdAt: now, updatedAt: now })
})

afterEach(async () => {
  await awaitPushMirrorSyncs()
  if (deps) await deps.coordinator.stop()
  if (gitea) await gitea.close()
  if (target) await target.cleanup()
  for (const [key, value] of savedEnv) {
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
  savedEnv.clear()
})

describe('主机版单连接：代码同步与数据库连接', () => {
  it('Gitea 慢（2.5s）时，并发普通请求立刻返回，不等数据库连接', async () => {
    const repo = await createBuiltinRepo('慢同步库')
    await addMirror(repo.id)
    fake.pushMirrorDeleteDelayMs = 2_500

    // 删库会停在「停代码同步」（每个镜像删 2.5s）；此时数据库连接必须空闲。
    const deleting = rpc('repo/delete', { id: repo.id })
    await new Promise((resolve) => setTimeout(resolve, 200))

    const started = Date.now()
    const listed = await rpc('task/list', {})
    const elapsed = Date.now() - started
    expect(listed.status).toBe(200)
    // 修复前：唯一连接被事务占住，这里会等到 10s 连接超时（500）。
    expect(elapsed).toBeLessThan(1_000)

    const deleted = await deleting
    expect(deleted.status).toBe(200)
  }, 30_000)

  it('删代码库是 fail-closed：停代码同步失败就不删库', async () => {
    const repo = await createBuiltinRepo('停同步失败库')
    await addMirror(repo.id)
    fake.pushMirrorDeleteStatus = 500

    const deleted = await rpc('repo/delete', { id: repo.id })
    expect(deleted.status, JSON.stringify(deleted.body)).toBe(409)
    const [row] = await target.database.orm.select().from(repos).limit(1)
    expect(row?.deletedAt).toBeNull()
    // 镜像还在远端：删除必须中止在「停同步」这一步。
    expect((fake.pushMirrors.get(repo.giteaRepo.id) ?? []).length).toBe(1)
  })

  it('停代码同步成功后才删库：镜像被清空、库被软删', async () => {
    const repo = await createBuiltinRepo('正常删库')
    await addMirror(repo.id)

    const deleted = await rpc('repo/delete', { id: repo.id })
    expect(deleted.status).toBe(200)
    expect((fake.pushMirrors.get(repo.giteaRepo.id) ?? []).length).toBe(0)
    const [row] = await target.database.orm.select().from(repos).limit(1)
    expect(row?.deletedAt).not.toBeNull()
  })

  it('并发「加镜像」与「删库」串行化：最终不残留镜像', async () => {
    const repo = await createBuiltinRepo('并发库')
    // 加镜像要先列一次远端镜像：把它拖慢，制造与删库重叠的窗口。
    fake.pushMirrorListDelayMs = 300

    const adding = addMirror(repo.id)
    await new Promise((resolve) => setTimeout(resolve, 50))
    const deleting = rpc('repo/delete', { id: repo.id })

    const [added, deleted] = await Promise.all([adding, deleting])
    expect(added.status).toBe(200)
    expect(deleted.status).toBe(200)
    expect((fake.pushMirrors.get(repo.giteaRepo.id) ?? []).length).toBe(0)
    const [row] = await target.database.orm.select().from(repos).limit(1)
    expect(row?.deletedAt).not.toBeNull()
  }, 30_000)

  it('删团队是 fail-closed：停代码同步失败就不删团队', async () => {
    const repo = await createBuiltinRepo('团队库')
    await addMirror(repo.id)
    // 团队删除要求没有活库：把库软删（模拟「已删库收尾」场景），mirror 仍在远端。
    await target.query('UPDATE "repos" SET "deletedAt" = 1 WHERE "id" = $1', [repo.id])
    fake.pushMirrorDeleteStatus = 500

    const deleted = await rpc('team/delete', { id: teamId })
    expect(deleted.status, JSON.stringify(deleted.body)).toBe(409)
    const [team] = await target.query<{ deletedAt: number | null }>(
      'SELECT "deletedAt"::bigint AS "deletedAt" FROM "teams" WHERE "id" = $1',
      [teamId],
    )
    expect(team?.deletedAt).toBeNull()
  })
})
