import { mkdirSync, rmSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import { join } from 'node:path'
import { eq } from 'drizzle-orm'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { buildApp } from '../../src/app-builder.js'
import { repos, teamMembers, teams } from '../../src/db/schema.js'
import { createServerDependencies } from '../../src/dependencies.js'
import {
  awaitTeamSyncs,
  readTeamGiteaAccess,
  syncSelf,
  syncTeam,
} from '../../src/gitea-team-sync.js'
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
const SERVICE_TOKEN = 'gitea-service-token-team-sync'
const attachmentDir = join(process.cwd(), '..', 'tmp', 'gitea-team-sync-attachments')

type FakeServer = { url: string; close: () => Promise<void> }

let center: Server
let base: string
let target: OpenTestDatabase
let ownerToken: string
let memberToken: string
let pendingToken: string
let outsiderToken: string
let superToken: string
let ownerId: number
let memberId: number
let pendingId: number
let outsiderId: number
let teamId: number
let repoId: number
let fake: FakeGitea
let gitea: FakeServer
let deps: ReturnType<typeof createServerDependencies>
const savedEnv = new Map<string, string | undefined>()

function setConfigEnv(): void {
  const values = {
    [KEYS.url]: gitea.url,
    [KEYS.token]: SERVICE_TOKEN,
    [KEYS.org]: 'beecodeai',
  }
  for (const [key, value] of Object.entries(values)) process.env[key] = value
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

async function waitFor(check: () => boolean, timeoutMs = 3000): Promise<void> {
  const start = Date.now()
  while (!check()) {
    if (Date.now() - start > timeoutMs) throw new Error('waitFor timeout')
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
}

async function userIdOf(token: string): Promise<number> {
  const { body } = await rpc('auth/me', {}, humanHeaders(token))
  return Number((body.user as { id: number }).id)
}

async function seedRepo(): Promise<void> {
  const now = Date.now()
  const name = '内置库'
  const giteaName = giteaRepoName(name, 1)
  const fakeRepo = fake.createRepo(giteaName)
  const [row] = await target.database.orm
    .insert(repos)
    .values({
      teamId,
      name,
      repoType: 'builtin_gitea',
      computerId: null,
      gitUrl: `${gitea.url}/beecodeai/${giteaName}.git`,
      branch: 'main',
      giteaRepoId: fakeRepo.id,
      giteaRepoName: giteaName,
      giteaSyncError: null,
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
  repoId = Number(row.id)
}

beforeEach(async () => {
  mkdirSync(attachmentDir, { recursive: true })
  fake = new FakeGitea()
  gitea = await startFakeServer()
  target = await openTestDatabase('gitea_team_sync')
  ownerToken = await seedHumanSession(target.database, 'team-owner')
  memberToken = await seedHumanSession(target.database, 'team-member')
  pendingToken = await seedHumanSession(target.database, 'team-pending')
  outsiderToken = await seedHumanSession(target.database, 'team-outsider')
  superToken = await seedHumanSession(target.database, 'team-super', { isSuperAdmin: true })
  deps = createServerDependencies(target.database, {
    daemonTransport: createTestDaemonTransport(target.database),
    publicUrl: 'https://center.example.test',
    attachmentDir,
  })
  const app = buildApp({ deps, router: createRouterForTest() })
  center = createServer(toNodeHandler(app, deps))
  await new Promise<void>((resolve) => center.listen(0, '127.0.0.1', resolve))
  const address = center.address()
  if (!address || typeof address === 'string') throw new Error('missing center address')
  base = `http://127.0.0.1:${address.port}`
  ownerId = await userIdOf(ownerToken)
  memberId = await userIdOf(memberToken)
  pendingId = await userIdOf(pendingToken)
  outsiderId = await userIdOf(outsiderToken)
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
    { teamId, userId: memberId, role: 'member', createdAt: now, updatedAt: now },
    { teamId, userId: pendingId, role: 'member', createdAt: now, updatedAt: now },
  ])
  fake.addUser(String(ownerId), 'owner-gitea')
  fake.addUser(String(memberId), 'member-gitea')
  await seedRepo()
  for (const key of Object.values(KEYS)) savedEnv.set(key, process.env[key])
  setConfigEnv()
})

afterEach(async () => {
  try {
    await awaitTeamSyncs()
  } catch {
    // 用例失败时也要尽量清理
  }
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

function createRouterForTest() {
  // 与生产同一套路由注册；这里只避免把 register 列表再抄一遍。
  return createRouter()
}

describe('团队 Gitea 访问同步', () => {
  it('创建团队、加负责人 / 已登录成员、挂仓库，未登录成员 pending', async () => {
    const { body } = await rpc('team/syncGiteaAccess', { teamId })
    expect(body.ok).toBe(true)
    expect(body.teamCreated).toBe(true)
    expect(body.membersAdded).toBe(2)
    expect(body.reposAttached).toBe(1)
    expect(body.pendingLogins).toEqual([{ userId: pendingId, name: expect.any(String) }])
    const giteaTeamId = Number(
      (await target.database.orm.select({ id: teams.giteaTeamId }).from(teams).where(eqTeam()))[0]
        ?.id,
    )
    expect(giteaTeamId).toBeGreaterThan(0)
    expect([...(fake.teamMembers.get(giteaTeamId) ?? [])].sort()).toEqual([
      'member-gitea',
      'owner-gitea',
    ])
    expect(fake.requestsMatching('PUT', '/members/pending-gitea')).toHaveLength(0)
    expect(fake.requestsMatching('PUT', `/teams/${giteaTeamId}/repos/beecodeai/`).length).toBe(1)

    const access = await rpc('team/giteaAccess', { teamId })
    expect(access.body).toMatchObject({
      state: 'enabled',
      enabledCount: 2,
      unsyncedCount: 0,
    })
    expect(access.body.pendingLogins).toEqual([{ userId: pendingId, name: expect.any(String) }])
  })

  it('自动触发在未映射团队上 no-op；只有更新访问权限才懒创建', async () => {
    await rpc('team/addMember', { teamId, userId: outsiderId })
    await awaitTeamSyncs()
    expect(fake.requestsMatching('POST', '/orgs/beecodeai/teams')).toHaveLength(0)

    await rpc('team/syncGiteaAccess', { teamId })
    expect(fake.requestsMatching('POST', '/orgs/beecodeai/teams').length).toBe(1)
  })

  it('加成员后立刻移出，最终 Gitea 没有该成员', async () => {
    await rpc('team/syncGiteaAccess', { teamId })
    fake.addUser(String(outsiderId), 'outsider-gitea')
    await rpc('team/addMember', { teamId, userId: outsiderId })
    await rpc('team/removeMember', { teamId, userId: outsiderId })
    await awaitTeamSyncs()
    const giteaTeamId = await currentGiteaTeamId()
    expect(fake.teamMembers.get(giteaTeamId) ?? new Set()).not.toContain('outsider-gitea')
  })

  it('移除成员与 syncSelf 交错，最终 Gitea 没有该成员', async () => {
    await rpc('team/syncGiteaAccess', { teamId })
    fake.addUser(String(outsiderId), 'outsider-gitea')
    await rpc('team/addMember', { teamId, userId: outsiderId })
    await awaitTeamSyncs()
    await rpc('team/removeMember', { teamId, userId: outsiderId })
    await rpc('gitea/syncSelf', {}, humanHeaders(outsiderToken))
    await awaitTeamSyncs()
    const giteaTeamId = await currentGiteaTeamId()
    expect(fake.teamMembers.get(giteaTeamId) ?? new Set()).not.toContain('outsider-gitea')
  })

  it('syncSelf 读完成员后移除提交，最终仍没有该成员', async () => {
    await rpc('team/syncGiteaAccess', { teamId })
    fake.addUser(String(outsiderId), 'outsider-gitea')
    await rpc('team/addMember', { teamId, userId: outsiderId })
    await awaitTeamSyncs()
    // DB 仍是成员，但 Gitea 团队里先移除，确保 syncSelf 这次是真正新增。
    fake.teamMembers.get(await currentGiteaTeamId())?.delete('outsider-gitea')
    fake.memberAddDelayMs = 300
    fake.requests.length = 0

    const selfPromise = rpc('gitea/syncSelf', {}, humanHeaders(outsiderToken))
    await waitFor(() =>
      fake.requests.some(
        (request) => request.method === 'PUT' && request.path.includes('/members/outsider-gitea'),
      ),
    )
    // 新 PUT 还在 delay 中，尚未真正加入；此时移除提交，移除同步排在其后。
    expect(fake.teamMembers.get(await currentGiteaTeamId()) ?? new Set()).not.toContain(
      'outsider-gitea',
    )
    await rpc('team/removeMember', { teamId, userId: outsiderId })
    await selfPromise
    await awaitTeamSyncs()

    const giteaTeamId = await currentGiteaTeamId()
    expect(fake.teamMembers.get(giteaTeamId) ?? new Set()).not.toContain('outsider-gitea')
  })

  it('已映射团队 404 时重建；无 live 库时收敛并清 giteaSyncError', async () => {
    await rpc('team/syncGiteaAccess', { teamId })
    const oldTeamId = await currentGiteaTeamId()
    fake.teams.delete(oldTeamId)
    fake.teamMembers.delete(oldTeamId)
    const rebuilt = await rpc('team/syncGiteaAccess', { teamId })
    expect(rebuilt.body.teamCreated).toBe(true)
    const newTeamId = await currentGiteaTeamId()
    expect(newTeamId).not.toBe(oldTeamId)
    expect(fake.requestsMatching('POST', '/orgs/beecodeai/teams').length).toBe(2)

    await target.database.orm.update(teams).set({ giteaSyncError: '旧错误' }).where(eqTeam())
    await target.database.orm.update(repos).set({ deletedAt: Date.now() }).where(eqRepo())
    const skipped = await syncTeam(target.database.orm, deps.secretBox, teamId, {
      deadline: Date.now() + 20_000,
      createTeam: false,
    })
    expect(skipped.skipped).toBe('no-builtin-repos')
    expect(skipped.error).toBeNull()
    const [row] = await target.database.orm
      .select({ error: teams.giteaSyncError })
      .from(teams)
      .where(eqTeam())
    // 有映射但无 live 库：改名 / units 已收敛，旧 error 必须清掉。
    expect(row?.error).toBeNull()
  })

  it('成员超过 30 人时，移除第 2 页成员也能生效', async () => {
    await rpc('team/syncGiteaAccess', { teamId })
    const now = Date.now()
    let lastUserId = 0
    let lastUsername = ''
    for (let index = 0; index < 31; index += 1) {
      const token = await seedHumanSession(target.database, `bulk-member-${index}`)
      const userId = await userIdOf(token)
      await target.database.orm
        .insert(teamMembers)
        .values({ teamId, userId, role: 'member', createdAt: now, updatedAt: now })
      lastUserId = userId
      lastUsername = `bulk-gitea-${index}`
      fake.addUser(String(userId), lastUsername)
    }
    await rpc('team/syncGiteaAccess', { teamId })
    const giteaTeamId = await currentGiteaTeamId()
    expect(fake.teamMembers.get(giteaTeamId)?.size ?? 0).toBeGreaterThan(30)
    expect(fake.teamMembers.get(giteaTeamId)).toContain(lastUsername)
    expect(
      fake.requests.some(
        (request) =>
          request.path.includes('/members') &&
          request.query.get('page') === '2' &&
          request.query.get('limit') === '30',
      ),
    ).toBe(true)

    await rpc('team/removeMember', { teamId, userId: lastUserId })
    await awaitTeamSyncs()
    expect(fake.teamMembers.get(giteaTeamId) ?? new Set()).not.toContain(lastUsername)
  })

  it('清残留只移除其它已映射团队，跳过 Owners / 未映射团队', async () => {
    await rpc('team/syncGiteaAccess', { teamId })
    const repo = [...fake.repos.values()].find((item) => item.name === giteaRepoName('内置库', 1))
    if (!repo) throw new Error('fake repo missing')
    const now = Date.now()
    await target.database.orm.insert(teams).values({
      ownerUserId: ownerId,
      name: '其它团队',
      description: null,
      giteaTeamId: 999,
      giteaTeamName: 'other-999',
      createdAt: now,
      updatedAt: now,
    })
    fake.teams.set(999, {
      id: 999,
      name: 'other-999',
      includesAllRepositories: false,
      permission: 'write',
      units: [],
    })
    fake.attachTeam(repo, 999)
    fake.attachTeam(repo, 1) // Owners：includesAllRepositories，不能动
    await rpc('team/syncGiteaAccess', { teamId })
    expect(fake.repoTeams.get(repo.id) ?? new Set()).not.toContain(999)
    expect(fake.repoTeams.get(repo.id) ?? new Set()).toContain(1)
  })

  it('no-team no-op；已删团队无映射清 error 且不发 Gitea 请求', async () => {
    await target.database.orm.update(teams).set({ giteaSyncError: '旧错误' }).where(eqTeam())
    fake.requests.length = 0
    const noTeam = await syncTeam(target.database.orm, deps.secretBox, teamId, {
      deadline: Date.now() + 20_000,
      createTeam: false,
    })
    expect(noTeam.skipped).toBe('no-team')
    expect(fake.requests).toHaveLength(0)

    await target.database.orm.update(teams).set({ deletedAt: Date.now() }).where(eqTeam())
    const deleted = await syncTeam(target.database.orm, deps.secretBox, teamId, {
      deadline: Date.now() + 20_000,
      createTeam: false,
    })
    expect(deleted.skipped).toBe('team-deleted')
    expect(fake.requests).toHaveLength(0)
    const [row] = await target.database.orm
      .select({ error: teams.giteaSyncError })
      .from(teams)
      .where(eqTeam())
    // 无 giteaTeamId = 没有可撤销的 Gitea 对象，清掉旧 error 即可，不能读配置。
    expect(row?.error).toBeNull()
  })

  it('自动触发遇到已映射团队 404 也会重建；POST 失败保留旧映射', async () => {
    await rpc('team/syncGiteaAccess', { teamId })
    const oldId = await currentGiteaTeamId()
    fake.teams.delete(oldId)
    fake.teamMembers.delete(oldId)
    await rpc('team/addMember', { teamId, userId: memberId })
    await awaitTeamSyncs()
    const rebuiltId = await currentGiteaTeamId()
    expect(rebuiltId).not.toBe(oldId)

    fake.teams.delete(rebuiltId)
    fake.teamMembers.delete(rebuiltId)
    fake.overrides.push({
      method: 'POST',
      path: '/api/v1/orgs/beecodeai/teams',
      status: 500,
    })
    await rpc('team/addMember', { teamId, userId: memberId })
    await awaitTeamSyncs()
    const [row] = await target.database.orm
      .select({ id: teams.giteaTeamId, error: teams.giteaSyncError })
      .from(teams)
      .where(eqTeam())
    expect(Number(row?.id)).toBe(rebuiltId)
    expect(row?.error).toBeTruthy()
  })

  it('deadline 已过期时 syncTeam 不发 Gitea 请求', async () => {
    // 先让团队有映射：未映射 + createTeam:false 是 no-op，本来就不该发请求。
    await rpc('team/syncGiteaAccess', { teamId })
    fake.requests.length = 0
    const result = await syncTeam(target.database.orm, deps.secretBox, teamId, {
      deadline: Date.now() - 1,
      createTeam: false,
    })
    expect(result.error?.code).toBe('gitea_unreachable')
    expect(fake.requests).toHaveLength(0)
  })

  it('有内置库但未建团队：配置正常 not-enabled，配置缺失 not-configured', async () => {
    const normal = await rpc('team/giteaAccess', { teamId })
    expect(normal.body.state).toBe('not-enabled')

    delete process.env[KEYS.url]
    delete process.env[KEYS.token]
    delete process.env[KEYS.org]
    const missing = await rpc('team/giteaAccess', { teamId })
    expect(missing.body.state).toBe('not-configured')
    expect(String(missing.body.message)).toContain('内置 Git')
  })

  it('giteaAccess 只按 desired ∩ 成员计数；5s deadline 返回 unavailable', async () => {
    await rpc('team/syncGiteaAccess', { teamId })
    const giteaTeamId = await currentGiteaTeamId()
    fake.addUser('9999', 'extra-old-member')
    fake.teamMembers.get(giteaTeamId)?.add('extra-old-member')
    const access = await rpc('team/giteaAccess', { teamId })
    expect(access.body.enabledCount).toBe(2)

    const expired = await readTeamGiteaAccess(target.database.orm, deps.secretBox, teamId, {
      deadline: Date.now() - 1,
    })
    expect(expired.state).toBe('unavailable')
  })

  it('syncSelf 不把成员加回已软删团队，也不重建 404 团队', async () => {
    await rpc('team/syncGiteaAccess', { teamId })
    const giteaTeamId = await currentGiteaTeamId()
    fake.teamMembers.get(giteaTeamId)?.delete('member-gitea')
    await target.database.orm.update(teams).set({ deletedAt: Date.now() }).where(eqTeam())
    const deleted = await syncSelf(target.database.orm, deps.secretBox, memberId, {
      deadline: Date.now() + 20_000,
      retryDelaysMs: [0],
    })
    expect(deleted.teams).toBe(0)
    expect(fake.teamMembers.get(giteaTeamId) ?? new Set()).not.toContain('member-gitea')

    await target.database.orm.update(teams).set({ deletedAt: null }).where(eqTeam())
    fake.teams.delete(giteaTeamId)
    fake.teamMembers.delete(giteaTeamId)
    const missing = await syncSelf(target.database.orm, deps.secretBox, memberId, {
      deadline: Date.now() + 20_000,
      retryDelaysMs: [0],
    })
    expect(missing.joined).toBe(0)
    expect(fake.requestsMatching('POST', '/orgs/beecodeai/teams')).toHaveLength(1)
  })

  it('删团队收敛：外部改名后仍按 id 撤访问、清成员、墓碑、清映射', async () => {
    await rpc('team/syncGiteaAccess', { teamId })
    const giteaTeamId = await currentGiteaTeamId()
    const [repo] = await target.database.orm.select().from(repos).where(eqRepo())
    const giteaRepo = [...fake.repos.values()].find(
      (entry) => entry.id === Number(repo?.giteaRepoId),
    )
    if (!giteaRepo) throw new Error('gitea repo missing')
    // 模拟 Gitea 侧外部改名：DB 里还是旧名，撤访问必须按 id 取当前名。
    giteaRepo.name = giteaRepo.name + '-renamed-externally'
    await target.database.orm.update(repos).set({ deletedAt: Date.now() }).where(eqRepo())

    const { body } = await rpc('team/delete', { id: teamId })
    expect(body).toMatchObject({ deleted: true, giteaSyncError: null })
    expect(fake.repoTeams.get(giteaRepo.id)?.has(giteaTeamId)).toBe(false)
    expect(fake.teamMembers.get(giteaTeamId)?.size ?? 0).toBe(0)
    expect(fake.teams.get(giteaTeamId)?.name).toBe('deleted-' + String(teamId))
    expect(fake.teams.has(giteaTeamId)).toBe(true)

    const [row] = await target.database.orm.select().from(teams).where(eqTeam())
    expect(row?.giteaTeamId).toBeNull()
    expect(row?.giteaTeamName).toBeNull()
    expect(row?.giteaSyncError).toBeNull()
  })

  it('删团队墓碑 PATCH 失败保留映射，重试只补墓碑且不复活权限', async () => {
    await rpc('team/syncGiteaAccess', { teamId })
    const giteaTeamId = await currentGiteaTeamId()
    await target.database.orm.update(repos).set({ deletedAt: Date.now() }).where(eqRepo())
    fake.overrides.push({
      method: 'PATCH',
      path: '/api/v1/teams/' + String(giteaTeamId),
      status: 500,
    })

    const failed = await rpc('team/delete', { id: teamId })
    expect(String(failed.body.giteaSyncError)).toBeTruthy()
    expect(fake.teamMembers.get(giteaTeamId)?.size ?? 0).toBe(0)
    expect(fake.teams.get(giteaTeamId)?.name).not.toBe('deleted-' + String(teamId))
    let [row] = await target.database.orm.select().from(teams).where(eqTeam())
    expect(Number(row?.giteaTeamId)).toBe(giteaTeamId)
    expect(row?.giteaSyncError).toBeTruthy()

    fake.overrides.length = 0
    fake.requests.length = 0
    const retry = await rpc(
      'gitea/retrySync',
      { kind: 'team', id: teamId },
      humanHeaders(superToken),
    )
    expect(retry.body.ok).toBe(true)
    expect(fake.teams.get(giteaTeamId)?.name).toBe('deleted-' + String(teamId))
    ;[row] = await target.database.orm.select().from(teams).where(eqTeam())
    expect(row?.giteaTeamId).toBeNull()
    expect(row?.giteaSyncError).toBeNull()
    expect(fake.requestsMatching('PUT', '/teams/')).toHaveLength(0)
  })

  it('删团队撤成员失败时不立墓碑；重试不把成员加回', async () => {
    await rpc('team/syncGiteaAccess', { teamId })
    const giteaTeamId = await currentGiteaTeamId()
    await target.database.orm.update(repos).set({ deletedAt: Date.now() }).where(eqRepo())
    fake.overrides.push({
      method: 'DELETE',
      path: '/api/v1/teams/' + String(giteaTeamId) + '/members/member-gitea',
      status: 500,
    })

    const failed = await rpc('team/delete', { id: teamId })
    expect(String(failed.body.giteaSyncError)).toBeTruthy()
    expect(fake.teams.get(giteaTeamId)?.name).not.toBe('deleted-' + String(teamId))
    expect(fake.teamMembers.get(giteaTeamId)?.has('member-gitea')).toBe(true)

    fake.overrides.length = 0
    fake.requests.length = 0
    const retry = await rpc(
      'gitea/retrySync',
      { kind: 'team', id: teamId },
      humanHeaders(superToken),
    )
    expect(retry.body.ok).toBe(true)
    expect(fake.teams.get(giteaTeamId)?.name).toBe('deleted-' + String(teamId))
    expect(fake.teamMembers.get(giteaTeamId)?.size ?? 0).toBe(0)
    expect(fake.requestsMatching('PUT', '/teams/')).toHaveLength(0)
  })

  it('已删团队无映射 + Gitea 未配置：删除 no-op，不写假 error', async () => {
    await target.database.orm.update(repos).set({ deletedAt: Date.now() }).where(eqRepo())
    delete process.env[KEYS.url]
    delete process.env[KEYS.token]
    delete process.env[KEYS.org]
    fake.requests.length = 0

    const { body } = await rpc('team/delete', { id: teamId })
    expect(body).toMatchObject({ deleted: true, giteaSyncError: null })
    expect(fake.requests).toHaveLength(0)
    const [row] = await target.database.orm.select().from(teams).where(eqTeam())
    expect(row?.giteaSyncError).toBeNull()
  })

  it('团队改名：PATCH 成功更新 giteaTeamName；冲突保留旧名 + error', async () => {
    await rpc('team/syncGiteaAccess', { teamId })
    const giteaTeamId = await currentGiteaTeamId()
    const renamed = giteaTeamName('新名字', teamId)
    await rpc('team/update', { id: teamId, name: '新名字' })
    await awaitTeamSyncs()
    expect(fake.teams.get(giteaTeamId)?.name).toBe(renamed)
    let [row] = await target.database.orm.select().from(teams).where(eqTeam())
    expect(row?.giteaTeamName).toBe(renamed)

    const conflict = giteaTeamName('冲突名字', teamId)
    fake.createTeam(conflict)
    await rpc('team/update', { id: teamId, name: '冲突名字' })
    await awaitTeamSyncs()
    ;[row] = await target.database.orm.select().from(teams).where(eqTeam())
    expect(row?.name).toBe('冲突名字')
    expect(row?.giteaTeamName).toBe(renamed)
    expect(row?.giteaSyncError).toBeTruthy()
  })

  it('仓库全软删后团队改名仍收敛并清 error', async () => {
    await rpc('team/syncGiteaAccess', { teamId })
    const giteaTeamId = await currentGiteaTeamId()
    await target.database.orm.update(repos).set({ deletedAt: Date.now() }).where(eqRepo())
    await target.database.orm.update(teams).set({ giteaSyncError: '旧错误' }).where(eqTeam())
    const renamed = giteaTeamName('软删后改名', teamId)
    await rpc('team/update', { id: teamId, name: '软删后改名' })
    await awaitTeamSyncs()

    expect(fake.teams.get(giteaTeamId)?.name).toBe(renamed)
    const [row] = await target.database.orm.select().from(teams).where(eqTeam())
    expect(row?.giteaTeamName).toBe(renamed)
    expect(row?.giteaSyncError).toBeNull()
  })

  it('删团队移仓库 500 时保留映射与旧挂载，重试收敛', async () => {
    await rpc('team/syncGiteaAccess', { teamId })
    const giteaTeamId = await currentGiteaTeamId()
    const [repo] = await target.database.orm.select().from(repos).where(eqRepo())
    if (!repo?.giteaRepoName) throw new Error('gitea repo name missing')
    await target.database.orm.update(repos).set({ deletedAt: Date.now() }).where(eqRepo())
    fake.overrides.push({
      method: 'DELETE',
      path:
        '/api/v1/teams/' + String(giteaTeamId) + '/repos/beecodeai/' + String(repo.giteaRepoName),
      status: 500,
    })

    const failed = await rpc('team/delete', { id: teamId })
    expect(String(failed.body.giteaSyncError)).toBeTruthy()
    expect(fake.teams.get(giteaTeamId)?.name).not.toBe('deleted-' + String(teamId))
    expect(fake.repoTeams.get(Number(repo.giteaRepoId))?.has(giteaTeamId)).toBe(true)
    let [row] = await target.database.orm.select().from(teams).where(eqTeam())
    expect(Number(row?.giteaTeamId)).toBe(giteaTeamId)
    expect(row?.giteaSyncError).toBeTruthy()

    fake.overrides.length = 0
    fake.requests.length = 0
    const retry = await rpc(
      'gitea/retrySync',
      { kind: 'team', id: teamId },
      humanHeaders(superToken),
    )
    expect(retry.body.ok).toBe(true)
    expect(fake.repoTeams.get(Number(repo.giteaRepoId))?.has(giteaTeamId)).toBe(false)
    expect(fake.teams.get(giteaTeamId)?.name).toBe('deleted-' + String(teamId))
    ;[row] = await target.database.orm.select().from(teams).where(eqTeam())
    expect(row?.giteaTeamId).toBeNull()
    expect(row?.giteaSyncError).toBeNull()
    expect(fake.requestsMatching('PUT', '/teams/')).toHaveLength(0)
  })

  it('删团队时 Gitea 团队已不存在：清映射即完成，不报永久失败', async () => {
    await rpc('team/syncGiteaAccess', { teamId })
    const giteaTeamId = await currentGiteaTeamId()
    await target.database.orm.update(repos).set({ deletedAt: Date.now() }).where(eqRepo())
    fake.teams.delete(giteaTeamId)
    fake.teamMembers.delete(giteaTeamId)

    const { body } = await rpc('team/delete', { id: teamId })
    expect(body).toMatchObject({ deleted: true, giteaSyncError: null })
    const [row] = await target.database.orm.select().from(teams).where(eqTeam())
    expect(row?.giteaTeamId).toBeNull()
    expect(row?.giteaTeamName).toBeNull()
    expect(row?.giteaSyncError).toBeNull()
  })

  it('syncFailures 只读；含失败库与已删团队，排除软删库', async () => {
    const now = Date.now()
    await target.database.orm.update(repos).set({ giteaSyncError: '仓库同步失败' }).where(eqRepo())
    await target.database.orm.update(teams).set({ giteaSyncError: '团队同步失败' }).where(eqTeam())
    const [deletedTeam] = await target.database.orm
      .insert(teams)
      .values({
        ownerUserId: ownerId,
        name: '已删团队',
        description: null,
        giteaTeamId: 777,
        giteaTeamName: 'deleted-777',
        deletedAt: now,
        createdAt: now,
        updatedAt: now,
      })
      .returning({ id: teams.id })
    const [deletedRepo] = await target.database.orm
      .insert(repos)
      .values({
        teamId,
        name: '软删库',
        repoType: 'builtin_gitea',
        computerId: null,
        gitUrl: gitea.url + '/beecodeai/soft-deleted.git',
        branch: 'main',
        giteaRepoId: 55,
        giteaRepoName: 'soft-deleted',
        giteaSyncError: '软删错误',
        deletedAt: now,
        createdAt: now,
        updatedAt: now,
      })
      .returning({ id: repos.id })
    fake.requests.length = 0

    const { body } = await rpc('gitea/syncFailures', {}, humanHeaders(superToken))
    expect(fake.requests).toHaveLength(0)
    expect(body.repos).toEqual([
      {
        kind: 'repo',
        id: repoId,
        name: '内置库',
        teamName: '产品团队',
        gitUrl: expect.any(String),
        giteaRepoName: expect.any(String),
        error: '仓库同步失败',
      },
    ])
    expect(body.repos.some((item: { id: number }) => item.id === Number(deletedRepo?.id))).toBe(
      false,
    )
    expect(body.teams).toEqual(
      expect.arrayContaining([
        { kind: 'team', id: teamId, name: '产品团队', deleted: false, error: '团队同步失败' },
        {
          kind: 'team',
          id: Number(deletedTeam?.id),
          name: '已删团队',
          deleted: true,
          error: null,
        },
      ]),
    )
  })

  it('retrySync：非超管拒绝、项不存在 NotFound、repo 重试成功', async () => {
    const denied = await rpc('gitea/syncFailures', {}, humanHeaders(ownerToken))
    expect(denied.response.status).toBe(403)

    const missing = await rpc(
      'gitea/retrySync',
      { kind: 'repo', id: 999999 },
      humanHeaders(superToken),
    )
    expect(missing.response.status).toBe(404)

    await target.database.orm.update(repos).set({ giteaSyncError: '旧错误' }).where(eqRepo())
    const retry = await rpc(
      'gitea/retrySync',
      { kind: 'repo', id: repoId },
      humanHeaders(superToken),
    )
    expect(retry.body.ok).toBe(true)
    expect(retry.body.error).toBeNull()
    const [row] = await target.database.orm
      .select({ error: repos.giteaSyncError })
      .from(repos)
      .where(eqRepo())
    expect(row?.error).toBeNull()
  })
})

async function currentGiteaTeamId(): Promise<number> {
  const [row] = await target.database.orm
    .select({ id: teams.giteaTeamId })
    .from(teams)
    .where(eqTeam())
  return Number(row?.id)
}

function eqTeam() {
  return eq(teams.id, teamId)
}

function eqRepo() {
  return eq(repos.id, repoId)
}
