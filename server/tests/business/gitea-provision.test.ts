import { mkdirSync, rmSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import { join } from 'node:path'
import { eq } from 'drizzle-orm'
import { Client } from 'pg'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { buildApp } from '../../src/app-builder.js'
import { giteaSyncOutbox, repos, teamMembers, teams } from '../../src/db/schema.js'
import { createServerDependencies } from '../../src/dependencies.js'
import { enqueueGiteaSync } from '../../src/gitea-sync-outbox.js'
import { GiteaSyncWorker } from '../../src/gitea-sync-worker.js'
import { toNodeHandler } from '../../src/http-bridge.js'
import { createRouter } from '../../src/router-setup.js'
import { giteaRepoName, giteaTeamName } from '../../src/slug-name.js'
import { createTestDaemonTransport } from '../fixtures/daemon-transport.js'
import { FakeGitea } from '../fixtures/fake-gitea.js'
import { humanHeaders, seedHumanSession } from '../fixtures/human-session.js'
import { type OpenTestDatabase, openTestDatabase } from '../fixtures/postgres.js'

const KEYS = {
  url: 'BEECODEAI_SERVER_GITEA_URL',
  token: 'BEECODEAI_SERVER_GITEA_SERVICE_TOKEN',
  org: 'BEECODEAI_SERVER_GITEA_ORG',
} as const
const SERVICE_TOKEN = 'gitea-service-token-provision'

type FakeServer = { url: string; close: () => Promise<void> }

let center: Server
let base: string
let target: OpenTestDatabase
let deps: ReturnType<typeof createServerDependencies>
let ownerToken: string
let peerToken: string
let strangerToken: string
let superToken: string
let ownerId: number
let peerId: number
let pendingId: number
let teamId: number
let fake: FakeGitea
let gitea: FakeServer
const savedEnv = new Map<string, string | undefined>()
const attachmentDir = join(process.cwd(), '..', 'tmp', 'gitea-provision-attachments')

function setConfigEnv(
  overrides: Partial<Record<keyof typeof KEYS, string | undefined>> = {},
): void {
  const values: Record<keyof typeof KEYS, string | undefined> = {
    url: gitea?.url ?? 'http://127.0.0.1:1',
    token: SERVICE_TOKEN,
    org: 'beecodeai',
    ...overrides,
  }
  for (const key of Object.keys(KEYS) as Array<keyof typeof KEYS>) {
    const envKey = KEYS[key]
    const value = values[key]
    if (value === undefined) delete process.env[envKey]
    else process.env[envKey] = value
  }
}

async function startFakeServer(): Promise<FakeServer> {
  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = []
    for await (const chunk of req) chunks.push(chunk as Buffer)
    const response = await fake.fetch(new URL(req.url ?? '/', 'http://127.0.0.1'), {
      method: req.method,
      body: Buffer.concat(chunks).toString('utf8'),
    })
    res.statusCode = response.status
    res.setHeader('content-type', response.headers.get('content-type') ?? 'application/json')
    const location = response.headers.get('location')
    if (location) res.setHeader('location', location)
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

async function rpc(
  method: string,
  params: unknown = {},
  headers: Record<string, string> = humanHeaders(ownerToken),
): Promise<{ response: Response; body: Record<string, unknown> }> {
  const response = await fetch(`${base}/api/${method}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify(params),
  })
  return { response, body: (await response.json()) as Record<string, unknown> }
}

async function userIdOf(token: string): Promise<number> {
  const { body } = await rpc('auth/me', {}, humanHeaders(token))
  return Number((body.user as { id: number }).id)
}

async function seedRepoRow(values: {
  name: string
  gitUrl?: string | null
  branch?: string
  giteaRepoId?: number | null
  giteaRepoName?: string | null
  giteaSyncError?: string | null
  repoType?: 'builtin_gitea' | 'git'
}): Promise<number> {
  const now = Date.now()
  const [row] = await target.database.orm
    .insert(repos)
    .values({
      teamId,
      name: values.name,
      repoType: values.repoType ?? 'builtin_gitea',
      computerId: null,
      gitUrl: values.gitUrl ?? null,
      branch: values.branch ?? 'main',
      giteaRepoId: values.giteaRepoId ?? null,
      giteaRepoName: values.giteaRepoName ?? null,
      giteaSyncError: values.giteaSyncError ?? null,
      localPath: null,
      description: null,
      subdirectory: null,
      allowInitScript: false,
      initSh: null,
      workdirCacheJson: null,
      createdAt: now,
      updatedAt: now,
    })
    .returning({ id: repos.id })
  if (!row) throw new Error('repo insert failed')
  return Number(row.id)
}

async function outboxCount(): Promise<number> {
  const rows = await target.database.orm.select({ id: giteaSyncOutbox.id }).from(giteaSyncOutbox)
  return rows.length
}

async function repoRow(id: number) {
  const { body } = await rpc('repo/get', { id })
  return body
}

async function createBuiltinRepo(name = '官网'): Promise<Record<string, unknown>> {
  const { response, body } = await rpc('repo/create', {
    teamId,
    name,
    repoType: 'builtin_gitea',
  })
  expect(response.status).toBe(200)
  return body
}

async function auditRows(action: string) {
  return target.query<{ outcome: string }>(
    'SELECT outcome FROM "auditEvents" WHERE action = $1 ORDER BY id',
    [action],
  )
}

beforeEach(async () => {
  mkdirSync(attachmentDir, { recursive: true })
  fake = new FakeGitea()
  gitea = await startFakeServer()
  target = await openTestDatabase('gitea_provision')
  ownerToken = await seedHumanSession(target.database, 'builtin-owner')
  peerToken = await seedHumanSession(target.database, 'builtin-peer')
  strangerToken = await seedHumanSession(target.database, 'builtin-stranger')
  superToken = await seedHumanSession(target.database, 'builtin-super', { isSuperAdmin: true })
  const pendingToken = await seedHumanSession(target.database, 'builtin-pending')
  deps = createServerDependencies(target.database, {
    daemonTransport: createTestDaemonTransport(target.database),
    publicUrl: 'https://center.example.test',
    attachmentDir,
  })
  const app = buildApp({ deps, router: createRouter() })
  center = createServer(toNodeHandler(app, deps))
  await new Promise<void>((resolve) => center.listen(0, '127.0.0.1', resolve))
  const address = center.address()
  if (!address || typeof address === 'string') throw new Error('missing center address')
  base = `http://127.0.0.1:${address.port}`
  ownerId = await userIdOf(ownerToken)
  peerId = await userIdOf(peerToken)
  pendingId = await userIdOf(pendingToken)
  const now = Date.now()
  const [team] = await target.database.orm
    .insert(teams)
    .values({
      ownerUserId: ownerId,
      name: '产品团队',
      description: null,
      createdAt: now,
      updatedAt: now,
    })
    .returning({ id: teams.id })
  if (!team) throw new Error('team insert failed')
  teamId = Number(team.id)
  await target.database.orm.insert(teamMembers).values([
    { teamId, userId: peerId, createdAt: now, updatedAt: now },
    { teamId, userId: pendingId, createdAt: now, updatedAt: now },
  ])
  fake.addUser(String(ownerId), 'owner-gitea')
  fake.addUser(String(peerId), 'peer-gitea')
  for (const key of Object.values(KEYS)) savedEnv.set(key, process.env[key])
  setConfigEnv()
})

afterEach(async () => {
  if (center) await new Promise<void>((resolve) => center.close(() => resolve()))
  if (gitea) await gitea.close()
  if (target) await target.cleanup()
  rmSync(attachmentDir, { recursive: true, force: true })
  for (const [key, value] of savedEnv) {
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
  savedEnv.clear()
})

describe('repo/create builtin_gitea', () => {
  it('creates the repo, team, owner and reports pending members', async () => {
    const body = await createBuiltinRepo()
    const id = Number(body.id)
    const expectedName = giteaRepoName('官网', id)
    expect(body).toMatchObject({
      repoType: 'builtin_gitea',
      branch: 'main',
      giteaRepoName: expectedName,
      giteaSyncError: null,
    })
    expect(String(body.gitUrl)).toBe(`${gitea.url}/beecodeai/${expectedName}.git`)
    expect(body.giteaPendingUserIds).toEqual([pendingId])

    const row = await repoRow(id)
    expect(row.gitUrl).toBe(body.gitUrl)
    expect(row.giteaRepoName).toBe(expectedName)

    const teamPost = fake.requestsMatching('POST', '/orgs/beecodeai/teams')[0]
    expect(teamPost?.body).toContain('"permission":"write"')
    expect(teamPost?.body).toContain('"repo.code"')
    const repoPost = fake.requestsMatching('POST', '/orgs/beecodeai/repos')[0]
    expect(repoPost?.body).toContain('"private":true')
    expect(repoPost?.body).toContain('"auto_init":true')
    expect(repoPost?.body).toContain('"default_branch":"main"')
    expect(fake.requestsMatching('PUT', '/teams/').length).toBeGreaterThan(0)
    expect(fake.requestsMatching('PUT', '/members/owner-gitea').length).toBe(1)
    expect(fake.requestsMatching('PUT', '/members/peer-gitea').length).toBe(1)
    expect([...fake.teamMembers.values()].flatMap((set) => [...set])).toEqual(
      expect.arrayContaining(['owner-gitea', 'peer-gitea']),
    )
  })

  it('rejects builtin with gitUrl or branch, even when null or empty', async () => {
    for (const extra of [{ gitUrl: null }, { gitUrl: '' }, { branch: null }, { branch: '' }]) {
      const { response, body } = await rpc('repo/create', {
        teamId,
        name: '官网',
        repoType: 'builtin_gitea',
        ...extra,
      })
      expect(response.status).toBe(400)
      expect(body.code).toBe('InvalidParams')
    }
    expect(await target.query('SELECT id FROM repos')).toEqual([])
  })

  it('does not insert a row when Gitea is not configured', async () => {
    setConfigEnv({ url: undefined })
    const { response, body } = await rpc('repo/create', {
      teamId,
      name: '官网',
      repoType: 'builtin_gitea',
    })
    expect(response.status).not.toBe(200)
    expect(body.code).toBe('gitea_not_configured')
    expect(await target.query('SELECT id FROM repos')).toEqual([])
  })

  it('does not insert a row when the token is not an admin', async () => {
    fake.userIsAdmin = false
    const { body } = await rpc('repo/create', {
      teamId,
      name: '官网',
      repoType: 'builtin_gitea',
    })
    expect(body.code).toBe('gitea_service_token_invalid')
    expect(await target.query('SELECT id FROM repos')).toEqual([])
  })

  it('keeps a retryable row when Gitea is unreachable', async () => {
    setConfigEnv({ url: 'http://127.0.0.1:1' })
    const body = await createBuiltinRepo()
    expect(body.gitUrl).toBeNull()
    expect(String(body.giteaSyncError)).toContain('连接 Gitea 失败')

    const row = await repoRow(Number(body.id))
    expect(row.gitUrl).toBeNull()
    expect(String(row.giteaSyncError)).toContain('连接 Gitea 失败')
    // P1：事务内已登记 outbox，崩溃/失败后 worker 能接手。
    expect(await outboxCount()).toBe(1)
  })

  it('提交后进程退出：重启的 worker 用 outbox 补上 gitUrl（E2）', async () => {
    setConfigEnv({ url: 'http://127.0.0.1:1' })
    const body = await createBuiltinRepo('崩溃恢复')
    const id = Number(body.id)
    expect(body.gitUrl).toBeNull()
    expect(await outboxCount()).toBe(1)

    // 模拟重启：状态只在数据库里，新 worker 按当前配置接手；把退避时间拨到现在。
    setConfigEnv()
    await target.database.orm.update(giteaSyncOutbox).set({ availableAt: Date.now() - 1_000 })
    const worker = new GiteaSyncWorker(target.database.orm, deps.secretBox)
    while (await worker.runOnce()) {
      // 只有这一条 repo 待办。
    }
    const row = await repoRow(id)
    expect(row.gitUrl).toBe(`${gitea.url}/beecodeai/${giteaRepoName('崩溃恢复', id)}.git`)
    expect(row.giteaSyncError).toBeNull()
    expect(await outboxCount()).toBe(0)
  })

  it('并发两次改名：都成功，最终状态与远端一致，无 500', async () => {
    const created = await createBuiltinRepo('并发改名')
    const id = Number(created.id)
    const [first, second] = await Promise.all([
      rpc('repo/update', { id, name: '并发改名A' }),
      rpc('repo/update', { id, name: '并发改名B' }),
    ])
    expect([first.response.status, second.response.status]).toEqual([200, 200])
    const row = await repoRow(id)
    expect(['并发改名A', '并发改名B']).toContain(String(row.name))
    expect(String(row.gitUrl)).toContain(giteaRepoName(String(row.name), id))
  })

  it('create 与 delete 并发：被删库最终归档、无孤儿映射、删除不报错（E6）', async () => {
    const hold = fake.holdNext({ method: 'POST', pathIncludes: '/orgs/beecodeai/repos' })
    const creating = rpc('repo/create', { teamId, name: '并发删库', repoType: 'builtin_gitea' })
    await hold.hit
    // 建库事务已提交、Gitea 建仓请求还挂起：此时删库。
    const [row] = await target.database.orm
      .select({ id: repos.id })
      .from(repos)
      .where(eq(repos.name, '并发删库'))
      .limit(1)
    const id = Number(row?.id)
    expect(id).toBeGreaterThan(0)
    const deleted = await rpc('repo/delete', { id })
    expect(deleted.response.status).toBe(200)
    expect(deleted.body.deleted).toBe(true)

    hold.release()
    const created = await creating
    expect(created.response.status).toBe(200)

    // 建仓已经发生，但本地已删：按远端 id 归档补偿，不留活着的孤儿仓库。
    const remoteName = giteaRepoName('并发删库', id)
    const remote = [...fake.repos.values()].find((entry) => entry.name === remoteName)
    expect(remote).toBeDefined()
    expect(remote?.archived).toBe(true)
    const [after] = await target.database.orm
      .select({ giteaRepoId: repos.giteaRepoId, deletedAt: repos.deletedAt })
      .from(repos)
      .where(eq(repos.id, id))
    expect(after?.deletedAt).not.toBeNull()
    expect(after?.giteaRepoId ?? null).toBeNull()
  })

  it('仓库收敛按当前成员对账：DB 已移除的成员会从 Gitea 团队撤销', async () => {
    const created = await createBuiltinRepo('成员对账')
    const id = Number(created.id)
    const teamName = giteaTeamName('产品团队', teamId)
    const giteaTeam = [...fake.teams.values()].find((entry) => entry.name === teamName)
    if (!giteaTeam) throw new Error('team missing')
    fake.teamMembers.get(giteaTeam.id)?.add('peer-gitea')

    await target.database.orm.delete(teamMembers).where(eq(teamMembers.teamId, teamId))
    const { response } = await rpc('repo/provision', { id })
    expect(response.status).toBe(200)
    expect([...(fake.teamMembers.get(giteaTeam.id) ?? [])]).not.toContain('peer-gitea')
  })

  it('移出团队后旧团队残留挂载：团队同步的双向对账会摘掉它', async () => {
    const created = await createBuiltinRepo('移出对账')
    const id = Number(created.id)
    const row = await repoRow(id)
    const repoName = String(row.giteaRepoName)
    const fakeRepo = [...fake.repos.values()].find((entry) => entry.name === repoName)
    if (!fakeRepo) throw new Error('gitea repo missing')
    const teamA = [...fake.teams.values()].find(
      (entry) => entry.name === giteaTeamName('产品团队', teamId),
    )
    if (!teamA) throw new Error('team A missing')
    expect(fake.repoTeams.get(fakeRepo.id)?.has(teamA.id)).toBe(true)

    const { body: teamB } = await rpc('team/create', { name: '另一团队', description: '' })
    const moved = await rpc('repo/update', { id, teamId: Number(teamB.id) })
    expect(moved.response.status).toBe(200)
    // 模拟旧快照把库挂回旧团队。
    fake.repoTeams.get(fakeRepo.id)?.add(teamA.id)

    const synced = await rpc('team/syncGiteaAccess', { teamId })
    expect(synced.response.status).toBe(200)
    expect([...(fake.repoTeams.get(fakeRepo.id) ?? [])]).not.toContain(teamA.id)

    // 反向：库属于团队 B 但 Gitea 上掉挂载，团队同步会挂回去。
    const teamBId = Number(teamB.id)
    const teamBRow = [...fake.teams.values()].find(
      (entry) => entry.name === giteaTeamName('另一团队', teamBId),
    )
    if (!teamBRow) throw new Error('team B missing in gitea')
    fake.repoTeams.get(fakeRepo.id)?.delete(teamBRow.id)
    const syncedB = await rpc('team/syncGiteaAccess', { teamId: teamBId })
    expect(syncedB.response.status).toBe(200)
    expect([...(fake.repoTeams.get(fakeRepo.id) ?? [])]).toContain(teamBRow.id)
  })

  it('basic tab 带旧 name 只改描述 + 并发改名：不回退名字，描述生效（E10 并发半场）', async () => {
    const created = await createBuiltinRepo('并发基线')
    const id = Number(created.id)
    const oldName = String(created.name)
    // 竞态的另一方走独立连接（模拟另一个客户端），不占应用池：单连接池（主机版）下应用池
    // 只有 1 条连接，若这里也从池里开事务，被测请求的预读就拿不到连接、只能在并发改名提交
    // 后才读到新名，「预读旧名 → 并发改名 → 请求事务」这条链就构造不出来。
    const rival = new Client({ connectionString: target.appUrl })
    await rival.connect()
    try {
      await rival.query('BEGIN')
      await rival.query('SELECT 1 FROM "repos" WHERE "id" = $1 FOR UPDATE', [id])
      await rival.query('UPDATE "repos" SET "name" = $2, "updatedAt" = $3 WHERE "id" = $1', [
        id,
        '并发新名',
        Date.now(),
      ])
      // 等并发事务拿到行锁，再让请求预读旧名后阻塞在 FOR UPDATE。
      await new Promise((resolve) => setTimeout(resolve, 100))
      const pending = rpc('repo/update', { id, name: oldName, description: '本次描述' })
      await new Promise((resolve) => setTimeout(resolve, 300))
      await rival.query('COMMIT')
      const updated = await pending
      expect(updated.response.status).toBe(200)
      expect(updated.body.name).toBe('并发新名')
      expect(updated.body.description).toBe('本次描述')

      const [row] = await target.database.orm
        .select({ name: repos.name, gitUrl: repos.gitUrl })
        .from(repos)
        .where(eq(repos.id, id))
      expect(row?.name).toBe('并发新名')
      expect(String(row?.gitUrl)).toContain(giteaRepoName('并发新名', id))
    } finally {
      await rival.end()
    }
  })

  it('改名的 404 按 id 重读当前名重试，不判仓库丢失（E4）', async () => {
    const created = await createBuiltinRepo('改名竞态')
    const id = Number(created.id)
    const oldRemote = String(created.giteaRepoName)
    const hold = fake.holdNext({
      method: 'PATCH',
      pathIncludes: `/repos/beecodeai/${oldRemote}`,
    })
    const renaming = rpc('repo/update', { id, name: '改名竞态B' })
    await hold.hit
    // 并发执行把远端改到了第三个名字，旧名的 PATCH 将 404。
    const remote = [...fake.repos.values()].find((entry) => entry.name === oldRemote)
    if (!remote) throw new Error('remote repo missing')
    remote.name = '改名竞态并发C'
    hold.release()

    const result = await renaming
    expect(result.response.status).toBe(200)
    expect(result.body.giteaSyncError).toBeNull()
    const target = giteaRepoName('改名竞态B', id)
    const row = await repoRow(id)
    expect(String(row.gitUrl)).toContain(target)
    expect(remote.name).toBe(target)
  })

  it('手动重试建库与并发改名：不建旧名孤儿，最终收敛到新名（E11）', async () => {
    setConfigEnv({ url: 'http://127.0.0.1:1' })
    const created = await createBuiltinRepo('重试创建')
    const id = Number(created.id)
    setConfigEnv()
    const hold = fake.holdNext({ method: 'POST', pathIncludes: '/orgs/beecodeai/repos' })
    const retry = rpc('repo/provision', { id })
    await hold.hit
    const renamed = await rpc('repo/update', { id, name: '重试创建B' })
    expect(renamed.response.status).toBe(200)
    hold.release()
    const retried = await retry
    expect(retried.response.status).toBe(200)

    const target = giteaRepoName('重试创建B', id)
    const row = await repoRow(id)
    expect(row.giteaRepoName).toBe(target)
    expect(String(row.gitUrl)).toContain(target)
    const remote = [...fake.repos.values()].find((entry) => entry.name === target)
    expect(remote?.archived).toBe(false)
    const stale = [...fake.repos.values()].filter(
      (entry) => entry.name === giteaRepoName('重试创建', id),
    )
    expect(stale.every((entry) => entry.archived)).toBe(true)
  })

  it('A 库慢收敛不阻塞 B 库建库（E5）', async () => {
    const slow = await createBuiltinRepo('慢库A')
    const slowId = Number(slow.id)
    const hold = fake.holdNext({
      method: 'PATCH',
      pathIncludes: `/repos/beecodeai/${String(slow.giteaRepoName)}`,
    })
    const slowUpdate = rpc('repo/update', { id: slowId, name: '慢库A改名' })
    await hold.hit
    const startedAt = Date.now()
    const fast = await createBuiltinRepo('快库B')
    const elapsed = Date.now() - startedAt
    expect(Number(fast.id)).toBeGreaterThan(0)
    expect(elapsed).toBeLessThan(3_000)
    hold.release()
    const updated = await slowUpdate
    expect(updated.response.status).toBe(200)
  })

  it('basic tab 带未变化的 name 只改描述：不登记 outbox、不调 Gitea', async () => {
    const created = await createBuiltinRepo('只改描述')
    const id = Number(created.id)
    const row = await repoRow(id)
    // create 的收敛已销账。
    expect(await outboxCount()).toBe(0)
    const patchesBefore = fake.requestsMatching('PATCH', '/repos/beecodeai/').length
    const { body } = await rpc('repo/update', {
      id,
      name: String(row.name),
      description: '只改描述',
    })
    expect(body.description).toBe('只改描述')
    expect(await outboxCount()).toBe(0)
    expect(fake.requestsMatching('PATCH', '/repos/beecodeai/').length).toBe(patchesBefore)
  })

  it('reports name conflict without creating or renaming', async () => {
    setConfigEnv({ url: 'http://127.0.0.1:1' })
    const first = await createBuiltinRepo()
    const id = Number(first.id)
    const occupied = fake.createRepo(giteaRepoName('官网', id))
    fake.collaborators.set(occupied.id, [{ login: 'someone' }])
    setConfigEnv()
    const { body } = await rpc('repo/provision', { id })
    expect(body.giteaErrorCode).toBe('gitea_name_conflict')
    expect(fake.requestsMatching('POST', '/orgs/beecodeai/repos')).toHaveLength(0)
    expect(fake.requestsMatching('PATCH', '/repos/beecodeai/')).toHaveLength(0)
  })

  it('reports team conflict without taking over the team', async () => {
    const targetName = giteaTeamName('产品团队', teamId)
    fake.createTeam(targetName)
    const body = await createBuiltinRepo()
    expect(body.gitUrl).toBeNull()
    expect(String(body.giteaSyncError)).toContain('同名团队')
    expect(fake.requestsMatching('PATCH', '/teams/')).toHaveLength(0)
  })

  it('returns within the 20s budget when Gitea hangs', async () => {
    const hanging = createServer(() => {})
    await new Promise<void>((resolve) => hanging.listen(0, '127.0.0.1', resolve))
    const address = hanging.address()
    if (!address || typeof address === 'string') throw new Error('missing hanging address')
    setConfigEnv({ url: `http://127.0.0.1:${address.port}` })
    const started = Date.now()
    const body = await createBuiltinRepo()
    const elapsed = Date.now() - started
    hanging.closeAllConnections()
    await new Promise<void>((resolve) => hanging.close(() => resolve()))
    expect(elapsed).toBeLessThan(21_000)
    expect(body.gitUrl).toBeNull()
    expect(String(body.giteaSyncError)).toContain('连接 Gitea')
  }, 30_000)
})

describe('repo/provision', () => {
  it('rejects non-builtin repos and non-members', async () => {
    const gitRepoId = await seedRepoRow({
      name: 'git-repo',
      repoType: 'git',
      gitUrl: 'https://example.test/git.git',
      branch: 'main',
    })
    const nonBuiltin = await rpc('repo/provision', { id: gitRepoId })
    expect(nonBuiltin.response.status).toBe(400)
    expect(nonBuiltin.body.code).toBe('InvalidParams')

    const builtin = await createBuiltinRepo('官网')
    const denied = await rpc(
      'repo/provision',
      { id: Number(builtin.id) },
      humanHeaders(strangerToken),
    )
    expect(denied.response.status).toBe(403)
    expect(denied.body.code).toBe('PermissionDenied')
    const audits = await auditRows('repo/provision')
    expect(audits.filter((row) => row.outcome === 'failure')).toHaveLength(1)
  })

  it('fails fast when the mapped repo left the configured org', async () => {
    const repo = fake.createRepo('moved-repo')
    repo.ownerLogin = 'other-org'
    const id = await seedRepoRow({
      name: 'moved',
      giteaRepoId: repo.id,
      giteaRepoName: 'moved-repo',
      gitUrl: `${gitea.url}/beecodeai/moved-repo.git`,
    })
    const { body } = await rpc('repo/provision', { id })
    expect(body.giteaErrorCode).toBe('gitea_repo_state_invalid')
    // 不可用：清 gitUrl，保留映射，任务选择 / task/create 立即挡住。
    expect(body.gitUrl).toBeNull()
    expect(body.giteaRepoName).toBe('moved-repo')
    expect(fake.requestsMatching('PATCH', '/repos/')).toHaveLength(0)
    expect(fake.requestsMatching('PUT', '/repos/')).toHaveLength(0)
    expect(fake.requestsMatching('POST', '/repos')).toHaveLength(0)

    // 转移回来：按 id 恢复并重新写回地址。
    repo.ownerLogin = 'beecodeai'
    const recovered = await rpc('repo/provision', { id })
    expect(recovered.body.giteaErrorCode).toBeNull()
    expect(String(recovered.body.gitUrl)).toContain('/beecodeai/')
  })

  it('does not recreate a missing repo unless recreateMissing is true', async () => {
    const id = await seedRepoRow({
      name: 'gone',
      giteaRepoId: 999,
      giteaRepoName: 'gone-999',
      gitUrl: `${gitea.url}/beecodeai/gone-999.git`,
    })
    const missing = await rpc('repo/provision', { id })
    expect(missing.body.giteaErrorCode).toBe('gitea_repo_missing')
    expect(missing.body.gitUrl).toBeNull()
    expect(missing.body.giteaRepoName).toBe('gone-999')
    expect(fake.requestsMatching('POST', '/orgs/beecodeai/repos')).toHaveLength(0)

    const blocked = await rpc('task/create', { repoId: id, title: '不应该创建' })
    expect(blocked.response.status).toBe(400)
    expect(blocked.body).toMatchObject({
      code: 'InvalidParams',
      message: '代码库暂不可用：Gitea 仓库不可用或还在创建中，请先在代码库详情处理',
    })

    const recreated = await rpc('repo/provision', { id, recreateMissing: true })
    expect(recreated.body.giteaErrorCode).toBeNull()
    expect(String(recreated.body.gitUrl)).toContain('/beecodeai/')
    const rows = await target.query<{ giteaRepoId: number }>(
      'SELECT "giteaRepoId" FROM repos WHERE id = $1',
      [id],
    )
    expect(rows[0]?.giteaRepoId).not.toBe(999)
    const audits = await auditRows('repo/provision')
    expect(audits.filter((row) => row.outcome === 'success')).toHaveLength(1)
  })

  it('reuses an empty leftover repo and initializes its own default branch', async () => {
    const id = await seedRepoRow({ name: '空库' })
    const name = giteaRepoName('空库', id)
    fake.createRepo(name, { empty: true, defaultBranch: 'master' })
    const { body } = await rpc('repo/provision', { id })
    expect(body.giteaErrorCode).toBeNull()
    expect(body.branch).toBe('master')
    const readme = fake.requestsMatching('POST', '/contents/README.md')[0]
    expect(readme?.body).toContain('"branch":"master"')
    expect(fake.requestsMatching('POST', '/orgs/beecodeai/repos')).toHaveLength(0)
  })

  it('syncs the owner before writing gitUrl and clears the error', async () => {
    const id = await seedRepoRow({ name: '官网', giteaSyncError: '旧错误' })
    const name = giteaRepoName('官网', id)
    fake.createRepo(name)
    const { body } = await rpc('repo/provision', { id })
    expect(body.giteaErrorCode).toBeNull()
    expect(body.giteaSyncError).toBeNull()
    expect(body.gitUrl).toContain(`/beecodeai/${name}.git`)
    expect(fake.requestsMatching('PUT', '/members/owner-gitea')).toHaveLength(1)
  })

  it('does not write gitUrl when the owner cannot be added', async () => {
    const id = await seedRepoRow({ name: '官网' })
    fake.createRepo(giteaRepoName('官网', id))
    fake.memberAddStatus = 500
    const { body } = await rpc('repo/provision', { id })
    expect(body.giteaErrorCode).toBe('gitea_provision_failed')
    expect(body.gitUrl).toBeNull()
    const rows = await target.query<{ gitUrl: string | null }>(
      'SELECT "gitUrl" FROM repos WHERE id = $1',
      [id],
    )
    expect(rows[0]?.gitUrl).toBeNull()
  })
})

describe('repo/update builtin_gitea', () => {
  it('rejects gitUrl by field presence, including null and empty', async () => {
    const body = await createBuiltinRepo()
    for (const value of [null, '', String(body.gitUrl)]) {
      const { response, body: error } = await rpc('repo/update', { id: body.id, gitUrl: value })
      expect(response.status).toBe(400)
      expect(error.code).toBe('InvalidParams')
    }
  })

  it('renames the Gitea repo and moves the address with it', async () => {
    const body = await createBuiltinRepo('官网')
    const id = Number(body.id)
    const updated = await rpc('repo/update', { id, name: '新官网' })
    expect(updated.response.status).toBe(200)
    const expected = giteaRepoName('新官网', id)
    expect(updated.body.giteaRepoName).toBe(expected)
    expect(String(updated.body.gitUrl)).toContain(`/beecodeai/${expected}.git`)
    expect(fake.requestsMatching('PATCH', '/repos/beecodeai/').length).toBe(1)
  })

  it('attaches the new team before detaching the old one', async () => {
    const created = await createBuiltinRepo('官网')
    const id = Number(created.id)
    const now = Date.now()
    const [nextTeam] = await target.database.orm
      .insert(teams)
      .values({
        ownerUserId: ownerId,
        name: '新团队',
        description: null,
        createdAt: now,
        updatedAt: now,
      })
      .returning({ id: teams.id })
    if (!nextTeam) throw new Error('team insert failed')
    const nextTeamId = Number(nextTeam.id)
    const moved = await rpc('repo/update', { id, teamId: nextTeamId })
    expect(moved.response.status).toBe(200)
    expect(moved.body.giteaSyncError).toBeNull()
    const attach = fake
      .requestsMatching('PUT', '/repos/')
      .filter((request) => request.path.startsWith('/api/v1/teams/'))
    const detach = fake
      .requestsMatching('DELETE', '/repos/')
      .filter((request) => request.path.startsWith('/api/v1/teams/'))
    expect(attach.length).toBeGreaterThan(0)
    expect(detach.length).toBeGreaterThan(0)
    expect(attach.at(-1)?.path).toContain('/repos/beecodeai/')
    expect(detach.at(-1)?.path).toContain('/repos/beecodeai/')
    expect(fake.requests.indexOf(attach.at(-1)!)).toBeLessThan(
      fake.requests.indexOf(detach.at(-1)!),
    )
    const row = await repoRow(id)
    expect(row.teamId).toBe(nextTeamId)
  })
})

describe('task/create availability', () => {
  it('rejects a builtin repo whose gitUrl is still null', async () => {
    const id = await seedRepoRow({ name: '创建中', giteaSyncError: '连接失败' })
    const { response, body } = await rpc('task/create', { repoId: id, title: '不应该创建' })
    expect(response.status).toBe(400)
    expect(body).toMatchObject({
      code: 'InvalidParams',
      message: '代码库暂不可用：Gitea 仓库不可用或还在创建中，请先在代码库详情处理',
    })
  })
})

describe('builtin_gitea regressions', () => {
  it('rejects a 409-conflict repo that has a collaborator', async () => {
    const name = giteaRepoName('官网', 1)
    const existing = fake.createRepo(name)
    fake.collaborators.set(existing.id, [{ login: 'outsider' }])
    fake.nameGetMisses = 1
    fake.createRepoStatus = 409
    const body = await createBuiltinRepo()
    expect(body.gitUrl).toBeNull()
    expect(String(body.giteaSyncError)).toContain('同名')
    expect(fake.requestsMatching('PUT', '/repos/')).toHaveLength(0)
    expect(fake.requestsMatching('PATCH', '/repos/')).toHaveLength(0)
  })

  it('rejects a 409-conflict repo owned by another DB row', async () => {
    const otherId = await seedRepoRow({ name: 'other' })
    const name = giteaRepoName('官网', 2)
    const existing = fake.createRepo(name)
    await target.query('UPDATE repos SET "giteaRepoId" = $1, "giteaRepoName" = $2 WHERE id = $3', [
      existing.id,
      name,
      otherId,
    ])
    fake.nameGetMisses = 1
    fake.createRepoStatus = 409
    const body = await createBuiltinRepo()
    expect(body.gitUrl).toBeNull()
    expect(String(body.giteaSyncError)).toContain('已被另一个代码库')
  })

  it('turns a 409 + 404 into a name conflict, not a provision failure', async () => {
    fake.nameGetMisses = 2
    fake.createRepoStatus = 409
    const body = await createBuiltinRepo()
    expect(body.gitUrl).toBeNull()
    expect(String(body.giteaSyncError)).toContain('同名')
    expect(fake.repos.size).toBe(0)
  })

  it('renames a 301-redirected repo back to the target name', async () => {
    const name = giteaRepoName('官网', 1)
    const old = fake.createRepo('old-name')
    fake.nameRedirects.set(name, old.name)
    const body = await createBuiltinRepo()
    expect(body.giteaRepoName).toBe(name)
    expect(body.gitUrl).toBe(`${gitea.url}/beecodeai/${name}.git`)
    expect(fake.repos.get(old.id)?.name).toBe(name)
    const patches = fake.requestsMatching('PATCH', '/repos/')
    expect(patches).toHaveLength(1)
    expect(JSON.parse(patches[0]!.body)).toEqual({ name })
  })

  it('does not project can* flags to an ordinary team member', async () => {
    const { body } = await rpc(
      'repo/create',
      { teamId, name: '成员库', repoType: 'builtin_gitea' },
      humanHeaders(peerToken),
    )
    expect('canManage' in body).toBe(false)
    expect('canGovern' in body).toBe(false)
  })

  it('detaches other mapped teams on provision and team change', async () => {
    const created = await createBuiltinRepo()
    const repoId = Number(created.id)
    const repoName = String(created.giteaRepoName)
    const giteaRepo = [...fake.repos.values()].find((entry) => entry.name === repoName)
    if (!giteaRepo) throw new Error('gitea repo missing')
    const now = Date.now()
    const [teamA] = await target.database.orm
      .select({ id: teams.giteaTeamId })
      .from(teams)
      .where(eq(teams.id, teamId))
    const teamB = fake.createTeam('team-b')
    await target.database.orm.insert(teams).values({
      ownerUserId: ownerId,
      name: '团队B',
      description: null,
      giteaTeamId: teamB.id,
      giteaTeamName: teamB.name,
      createdAt: now,
      updatedAt: now,
    })
    fake.attachTeam(giteaRepo, teamB.id)

    // 详情页重试也必须收敛残留团队，不能只挂当前团队就清 error。
    const provision = await rpc('repo/provision', { id: repoId })
    expect(provision.body.giteaErrorCode).toBeNull()
    expect(fake.repoTeams.get(giteaRepo.id)?.has(teamB.id)).toBe(false)
    expect(
      fake
        .requestsMatching('DELETE', '/teams/')
        .some((request) => request.path.includes(`/teams/${teamB.id}/repos/`)),
    ).toBe(true)

    const [dbC] = await target.database.orm
      .insert(teams)
      .values({
        ownerUserId: ownerId,
        name: '团队C',
        description: null,
        createdAt: now,
        updatedAt: now,
      })
      .returning({ id: teams.id })
    const updated = await rpc('repo/update', { id: repoId, teamId: Number(dbC!.id) })
    expect(updated.body.giteaSyncError).toBeNull()
    expect(fake.repoTeams.get(giteaRepo.id)?.has(Number(teamA?.id))).toBe(false)
    expect(
      fake
        .requestsMatching('DELETE', '/teams/')
        .some((request) => request.path.includes(`/teams/${String(teamA?.id)}/repos/`)),
    ).toBe(true)

    // 只改名也必须收敛上次失败留下的旧团队，不能只在换团队时 detach。
    const teamD = fake.createTeam('team-d')
    await target.database.orm.insert(teams).values({
      ownerUserId: ownerId,
      name: '团队D',
      description: null,
      giteaTeamId: teamD.id,
      giteaTeamName: teamD.name,
      createdAt: now,
      updatedAt: now,
    })
    fake.attachTeam(giteaRepo, teamD.id)
    const renamed = await rpc('repo/update', { id: repoId, name: '改名后的库' })
    expect(renamed.body.giteaSyncError).toBeNull()
    expect(fake.repoTeams.get(giteaRepo.id)?.has(teamD.id)).toBe(false)
    expect(
      fake
        .requestsMatching('DELETE', '/teams/')
        .some((request) => request.path.includes(`/teams/${teamD.id}/repos/`)),
    ).toBe(true)
  })

  it('records before and after in the provision success audit', async () => {
    const id = await seedRepoRow({ name: '审计库', giteaSyncError: '旧错误' })
    const name = giteaRepoName('审计库', id)
    fake.createRepo(name)
    const { body } = await rpc('repo/provision', { id })
    expect(body.giteaErrorCode).toBeNull()
    const rows = await target.query<{
      outcome: string
      before: Record<string, unknown> | null
      after: Record<string, unknown> | null
    }>('SELECT outcome, before, after FROM "auditEvents" WHERE action = $1 ORDER BY id', [
      'repo/provision',
    ])
    expect(rows).toHaveLength(1)
    expect(rows[0]!.before).toMatchObject({
      giteaRepoName: null,
      gitUrl: null,
      hasSyncError: true,
    })
    expect(rows[0]!.after).toMatchObject({
      giteaRepoName: name,
      gitUrl: String(body.gitUrl),
      recreated: false,
      pendingCount: 1,
    })
  })
})

describe('builtin_gitea team access', () => {
  it('adds an owner who logs into Gitea after creation on provision', async () => {
    fake.users.delete(String(ownerId))
    const created = await createBuiltinRepo()
    expect(created.giteaPendingUserIds).toContain(ownerId)
    const id = Number(created.id)
    fake.addUser(String(ownerId), 'owner-gitea')
    const provision = await rpc('repo/provision', { id })
    expect(provision.body.giteaErrorCode).toBeNull()
    expect(provision.body.giteaPendingUserIds).toEqual([pendingId])
    const team = [...fake.teams.values()].find(
      (entry) => entry.name === giteaTeamName('产品团队', teamId),
    )
    expect(team).toBeDefined()
    expect(fake.teamMembers.get(team!.id)).toContain('owner-gitea')
  })

  it('converges units on an existing team', async () => {
    const created = await createBuiltinRepo()
    const id = Number(created.id)
    const team = [...fake.teams.values()].find(
      (entry) => entry.name === giteaTeamName('产品团队', teamId),
    )
    if (!team) throw new Error('team missing')
    team.units = ['repo.code']
    const provision = await rpc('repo/provision', { id })
    expect(provision.body.giteaErrorCode).toBeNull()
    const patches = fake.requestsMatching('PATCH', '/teams/')
    expect(patches).toHaveLength(1)
    const patch = JSON.parse(patches[0]!.body) as { permission: string; units: string[] }
    expect(patch.permission).toBe('write')
    expect(patch.units).toHaveLength(8)
    expect(fake.teams.get(team.id)?.units).toHaveLength(8)
  })
})

describe('builtin_gitea units failure mapping', () => {
  it('maps a units PATCH 422 to provision_failed, not name conflict', async () => {
    const created = await createBuiltinRepo()
    const id = Number(created.id)
    const team = [...fake.teams.values()].find(
      (entry) => entry.name === giteaTeamName('产品团队', teamId),
    )
    if (!team) throw new Error('team missing')
    team.units = ['repo.code']
    fake.teamPatchStatus = 422
    const provision = await rpc('repo/provision', { id })
    expect(provision.body.giteaErrorCode).toBe('gitea_provision_failed')
    expect(String(provision.body.giteaSyncError)).not.toContain('同名团队')
    const row = await repoRow(id)
    expect(row.gitUrl).toBe(created.gitUrl)
  })
})

describe('repo delete convergence', () => {
  it('archives, clears collaborators, detaches the product team and keeps data', async () => {
    const created = await createBuiltinRepo('删库验收')
    const id = Number(created.id)
    const row = await repoRow(id)
    const fakeRepo = [...fake.repos.values()].find(
      (entry) => entry.name === String(row.giteaRepoName),
    )
    if (!fakeRepo) throw new Error('gitea repo missing')
    const giteaRepoId = fakeRepo.id
    const team = [...fake.teams.values()].find(
      (entry) => entry.name === giteaTeamName('产品团队', teamId),
    )
    if (!team) throw new Error('team missing')
    fake.attachTeam(fakeRepo, team.id)
    fake.collaborators.set(giteaRepoId, [{ login: 'outsider' }])
    expect(fake.repoTeams.get(giteaRepoId)?.has(team.id)).toBe(true)

    const deleted = await rpc('repo/delete', { id })
    expect(deleted.response.status).toBe(200)

    const worker = new GiteaSyncWorker(target.database.orm, deps.secretBox)
    while (await worker.runOnce()) {
      // 删库收尾只有这一条 repo 行。
    }

    expect(fake.repos.get(giteaRepoId)?.archived).toBe(true)
    expect(fake.collaborators.get(giteaRepoId) ?? []).toEqual([])
    expect(fake.repoTeams.get(giteaRepoId)?.has(team.id) ?? false).toBe(false)
    expect(fake.repos.has(giteaRepoId)).toBe(true)
    const [dbRow] = await target.database.orm
      .select({ deletedAt: repos.deletedAt })
      .from(repos)
      .where(eq(repos.id, id))
    expect(dbRow?.deletedAt).not.toBeNull()
  })
})

describe('repo delete convergence failure', () => {
  it('Gitea 归档失败仍返回删除成功、照发删除通知，行留给 worker 重试', async () => {
    const created = await createBuiltinRepo('删库归档失败')
    const id = Number(created.id)
    const name = String(created.giteaRepoName)
    const events: Array<{ type: string; repoId?: number }> = []
    const unsubscribe = deps.globalEvents.subscribe((event) => {
      events.push(event as { type: string; repoId?: number })
    })
    try {
      fake.overrides.push({ method: 'PATCH', path: `/api/v1/repos/beecodeai/${name}`, status: 500 })
      const deleted = await rpc('repo/delete', { id })
      expect(deleted.response.status).toBe(200)
      expect(deleted.body.deleted).toBe(true)

      // 删除已提交：outbox 行留着给 worker，删除通知必须已发出。
      expect(await outboxCount()).toBe(1)
      expect(events.some((event) => event.type === 'repo.updated' && event.repoId === id)).toBe(
        true,
      )
    } finally {
      unsubscribe()
    }

    // worker 退避重试后补齐远端归档。
    fake.overrides.length = 0
    await target.database.orm.update(giteaSyncOutbox).set({ availableAt: Date.now() - 1_000 })
    const worker = new GiteaSyncWorker(target.database.orm, deps.secretBox)
    while (await worker.runOnce()) {
      // 只有这一条删库待办。
    }
    const remote = [...fake.repos.values()].find((entry) => entry.name === name)
    expect(remote?.archived).toBe(true)
    expect(await outboxCount()).toBe(0)
  })
})

describe('gitea sync api', () => {
  it('syncStatus is superadmin-only; syncAll registers users and teams', async () => {
    await createBuiltinRepo('同步验收')
    await enqueueGiteaSync(target.database.orm, 'user', ownerId, { lastError: '测试失败' })

    const denied = await rpc('gitea/syncStatus', {}, humanHeaders(ownerToken))
    expect(denied.response.status).toBe(403)

    const status = await rpc('gitea/syncStatus', {}, humanHeaders(superToken))
    expect(status.response.status).toBe(200)
    expect(status.body.pendingCount).toBeGreaterThanOrEqual(1)
    expect(status.body.retryingCount).toBe(1)
    const errors = status.body.recentErrors as Array<Record<string, unknown>>
    expect(errors[0]).toMatchObject({ kind: 'user', error: '测试失败' })
    expect(String(errors[0]?.name)).toBeTruthy()

    const all = await rpc('gitea/syncAll', {}, humanHeaders(superToken))
    expect(all.response.status).toBe(200)
    const totals = all.body as { users: number; teams: number }
    expect(totals.users).toBeGreaterThanOrEqual(3)
    expect(totals.teams).toBeGreaterThanOrEqual(1)
  })
})

describe('detach retry', () => {
  it('worker retries a failed detach and removes the old team', async () => {
    const created = await createBuiltinRepo('detach重试')
    const id = Number(created.id)
    const repoName = String(created.giteaRepoName)
    const giteaRepo = [...fake.repos.values()].find((entry) => entry.name === repoName)
    if (!giteaRepo) throw new Error('gitea repo missing')
    const [oldTeam] = await target.database.orm
      .select({ giteaTeamId: teams.giteaTeamId })
      .from(teams)
      .where(eq(teams.id, teamId))
    const oldTeamId = Number(oldTeam?.giteaTeamId)
    expect(oldTeamId).toBeGreaterThan(0)

    const [newTeam] = await target.database.orm
      .insert(teams)
      .values({
        ownerUserId: ownerId,
        name: '重试团队',
        description: null,
        createdAt: Date.now(),
        updatedAt: Date.now(),
      })
      .returning({ id: teams.id })
    fake.overrides.push({
      method: 'DELETE',
      path:
        '/api/v1/teams/' +
        String(oldTeamId) +
        '/repos/' +
        fake.org +
        '/' +
        encodeURIComponent(repoName),
      status: 500,
    })

    const updated = await rpc('repo/update', { id, teamId: Number(newTeam?.id) })
    expect(String(updated.body.giteaSyncError)).toBeTruthy()
    expect(fake.repoTeams.get(giteaRepo.id)?.has(oldTeamId)).toBe(true)

    fake.overrides.length = 0
    const worker = new GiteaSyncWorker(target.database.orm, deps.secretBox)
    while (await worker.runOnce()) {
      // 这次只剩已失败的那条 repo 待办。
    }
    expect(fake.repoTeams.get(giteaRepo.id)?.has(oldTeamId)).toBe(false)
  })
})
