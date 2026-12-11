import { createServer, type Server } from 'node:http'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { buildApp } from '../../src/app-builder.js'
import { repos, teamMembers, teams } from '../../src/db/schema.js'
import { createServerDependencies, type ServerDependencies } from '../../src/dependencies.js'
import { awaitPushMirrorSyncs } from '../../src/gitea-push-mirror-sync.js'
import { METHOD_POLICY } from '../../src/method-policy.js'
import { createRouter } from '../../src/router-setup.js'
import { createTestDaemonTransport } from '../fixtures/daemon-transport.js'
import { FakeGitea, type FakeGiteaRepo } from '../fixtures/fake-gitea.js'
import { humanHeaders, seedHumanSession } from '../fixtures/human-session.js'
import { type OpenTestDatabase, openTestDatabase } from '../fixtures/postgres.js'

const KEYS = {
  url: 'BEECODEAI_SERVER_GITEA_URL',
  token: 'BEECODEAI_SERVER_GITEA_SERVICE_TOKEN',
  org: 'BEECODEAI_SERVER_GITEA_ORG',
} as const
const SERVICE_TOKEN = 'gitea-service-token-push-mirror'
const TOKEN = 'ghp_super_secret_token_value_1234567890'
const URL_A = 'https://github.com/acme/backup-a.git'
const URL_B = 'https://gitlab.example.test/team/backup-b.git'

type FakeServer = { url: string; close: () => Promise<void> }
type RpcResult = { status: number; body: Record<string, unknown> }

let app: ReturnType<typeof buildApp>
let target: OpenTestDatabase
let deps: ServerDependencies
let fake: FakeGitea
let gitea: FakeServer
let ownerToken = ''
let peerToken = ''
let strangerToken = ''
let ownerId = 0
let peerId = 0
let teamId = 0
const savedEnv = new Map<string, string | undefined>()

function setConfigEnv(url: string | undefined = gitea?.url): void {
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

async function rpc(method: string, params: unknown = {}, token = ownerToken): Promise<RpcResult> {
  const response = await app.request(`/api/${method}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...humanHeaders(token) },
    body: JSON.stringify(params),
  })
  return {
    status: response.status,
    body: (await response.json()) as Record<string, unknown>,
  }
}

async function userIdOf(token: string): Promise<number> {
  const { body } = await rpc('auth/me', {}, token)
  return Number((body.user as { id: number }).id)
}

async function createBuiltinRepo(name = '同步库'): Promise<{
  id: number
  giteaRepoName: string
  giteaRepo: FakeGiteaRepo
}> {
  const { status, body } = await rpc('repo/create', {
    teamId,
    name,
    repoType: 'builtin_gitea',
  })
  expect(status).toBe(200)
  const giteaRepoName = String(body.giteaRepoName)
  const giteaRepo = [...fake.repos.values()].find((repo) => repo.name === giteaRepoName)
  if (!giteaRepo) throw new Error('fake gitea repo missing')
  return { id: Number(body.id), giteaRepoName, giteaRepo }
}

async function mirrorView(repoId: number): Promise<Record<string, unknown>> {
  const { status, body } = await rpc('repo/pushMirrorGet', { repoId })
  expect(status).toBe(200)
  return body
}

async function auditRows(action: string, outcome = 'success') {
  return await target.query<{
    action: string
    outcome: string
    errorCode: string | null
    targetId: string
    before: unknown
    after: unknown
  }>('SELECT * FROM "auditEvents" WHERE action = $1 AND outcome = $2 ORDER BY id', [
    action,
    outcome,
  ])
}

beforeEach(async () => {
  fake = new FakeGitea()
  gitea = await startFakeServer()
  target = await openTestDatabase('repo_push_mirror')
  ownerToken = await seedHumanSession(target.database, 'mirror-owner')
  peerToken = await seedHumanSession(target.database, 'mirror-peer')
  strangerToken = await seedHumanSession(target.database, 'mirror-stranger')

  deps = createServerDependencies(target.database, {
    daemonTransport: createTestDaemonTransport(target.database),
    publicUrl: 'https://center.example.test',
  })
  app = buildApp({ deps, router: createRouter() })
  for (const key of Object.values(KEYS)) savedEnv.set(key, process.env[key])
  setConfigEnv()

  ownerId = await userIdOf(ownerToken)
  peerId = await userIdOf(peerToken)
  const now = Date.now()
  const [team] = await target.database.orm
    .insert(teams)
    .values({
      ownerUserId: ownerId,
      name: '同步团队',
      description: null,
      createdAt: now,
      updatedAt: now,
    })
    .returning({ id: teams.id })
  if (!team) throw new Error('team insert failed')
  teamId = Number(team.id)
  // 团队成员：peer 可以读和配置；stranger 不行。
  await target.database.orm
    .insert(teamMembers)
    .values({ teamId, userId: peerId, createdAt: now, updatedAt: now })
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

describe('repo/pushMirrorGet', () => {
  it('returns the exact view shape for a builtin repo without mirrors', async () => {
    const repo = await createBuiltinRepo()
    expect(await mirrorView(repo.id)).toEqual({
      repoMissing: false,
      archived: false,
      syncing: false,
      syncPending: false,
      mirrors: [],
    })
  })

  it('returns repoMissing normally instead of throwing when the Gitea repo is gone', async () => {
    const repo = await createBuiltinRepo()
    fake.repos.delete(repo.giteaRepo.id)
    expect(await mirrorView(repo.id)).toEqual({
      repoMissing: true,
      archived: false,
      syncing: false,
      syncPending: false,
      mirrors: [],
    })
  })

  it('reports archived and maps each mirror status independently', async () => {
    const repo = await createBuiltinRepo()
    fake.addPushMirror(repo.giteaRepo, { remoteAddress: URL_A, lastUpdate: '2026-10-30T05:00:00Z' })
    fake.addPushMirror(repo.giteaRepo, {
      remoteAddress: URL_B,
      lastError: 'Failed to authenticate for remote',
      lastUpdate: '2026-10-30T06:00:00Z',
    })
    repo.giteaRepo.archived = true
    const view = await mirrorView(repo.id)
    expect(view).toMatchObject({ repoMissing: false, archived: true, syncing: false })
    const mirrors = view.mirrors as Array<Record<string, unknown>>
    expect(mirrors).toHaveLength(2)
    expect(mirrors[0]).toMatchObject({
      remoteName: 'remote_1',
      url: URL_A,
      intervalSeconds: 7_200,
      syncOnCommit: true,
      status: 'ok',
      lastAttemptAt: Date.parse('2026-10-30T05:00:00Z'),
      error: null,
    })
    expect(mirrors[1]).toMatchObject({
      remoteName: 'remote_2',
      status: 'failed',
      error: { code: 'push_mirror_auth_failed' },
    })
  })
})

describe('repo/pushMirrorAdd', () => {
  it('creates a 2h/sync_on_commit mirror, audits without token, and syncs in background', async () => {
    const repo = await createBuiltinRepo()
    const added = await rpc('repo/pushMirrorAdd', {
      repoId: repo.id,
      url: URL_A,
      username: 'x-access-token',
      token: TOKEN,
    })
    expect(added.status).toBe(200)
    const addedMirrors = added.body.mirrors as Array<Record<string, unknown>>
    expect(addedMirrors).toHaveLength(1)
    expect(addedMirrors[0]).toMatchObject({
      remoteName: 'remote_1',
      url: URL_A,
      intervalSeconds: 7_200,
      syncOnCommit: true,
      status: 'pending',
      lastAttemptAt: null,
      error: null,
    })
    expect(JSON.stringify(added.body)).not.toContain(TOKEN)

    const post = fake.requestsMatching('POST', '/push_mirrors')[0]
    expect(post?.body).toContain('"interval":"2h"')
    expect(post?.body).toContain('"sync_on_commit":true')
    expect(post?.body).toContain(`"remote_address":"${URL_A}"`)
    expect(post?.body).toContain('"remote_username":"x-access-token"')
    expect(post?.body).toContain(`"remote_password":"${TOKEN}"`)
    // Gitea 把 token 写进 remote（测试夹具保留副本），但 API 不回显。
    expect(fake.pushMirrors.get(repo.giteaRepo.id)?.[0]?.remotePassword).toBe(TOKEN)

    const audits = await auditRows('repo/pushMirrorAdd')
    expect(audits).toHaveLength(1)
    expect(audits[0]?.targetId).toBe(String(repo.id))
    expect(audits[0]?.after).toEqual({
      url: URL_A,
      remoteName: 'remote_1',
      username: 'x-access-token',
    })
    expect(JSON.stringify(audits[0]?.before)).not.toContain(TOKEN)
    expect(JSON.stringify(audits[0]?.after)).not.toContain(TOKEN)

    await awaitPushMirrorSyncs()
    expect(fake.requestsMatching('POST', '/push_mirrors-sync')).toHaveLength(1)
    const view = await mirrorView(repo.id)
    const mirrors = view.mirrors as Array<Record<string, unknown>>
    expect(mirrors[0]).toMatchObject({ status: 'ok', error: null })
    expect(typeof mirrors[0]?.lastAttemptAt).toBe('number')
  })

  it('Gitea 侧并发改名后按 giteaRepoId 定位，镜像操作不 404（E4）', async () => {
    const repo = await createBuiltinRepo()
    // 模拟并发改名已落到 Gitea，本地行还是旧名。
    repo.giteaRepo.name = 'mirror-renamed-external'
    const added = await rpc('repo/pushMirrorAdd', {
      repoId: repo.id,
      url: URL_A,
      username: 'x-access-token',
      token: TOKEN,
    })
    expect(added.status).toBe(200)
    expect((added.body.mirrors as Array<Record<string, unknown>>).length).toBe(1)
    expect(fake.pushMirrors.get(repo.giteaRepo.id)?.length).toBe(1)

    const view = await mirrorView(repo.id)
    expect((view.mirrors as Array<Record<string, unknown>>).length).toBe(1)
  })

  it('顺序两次添加同一 URL 只保留一条镜像、只记一次审计（E9）', async () => {
    const repo = await createBuiltinRepo()
    const params = {
      repoId: repo.id,
      url: URL_A,
      username: 'x-access-token',
      token: TOKEN,
    }
    const first = await rpc('repo/pushMirrorAdd', params)
    expect(first.status).toBe(200)
    const second = await rpc('repo/pushMirrorAdd', params)
    expect(second.status).toBe(200)
    expect((second.body.mirrors as Array<Record<string, unknown>>).length).toBe(1)
    const creates = fake.requests.filter(
      (request) => request.method === 'POST' && request.path.endsWith('/push_mirrors'),
    )
    expect(creates).toHaveLength(1)
    expect(await auditRows('repo/pushMirrorAdd')).toHaveLength(1)

    const view = await mirrorView(repo.id)
    expect((view.mirrors as Array<Record<string, unknown>>).length).toBe(1)
  })

  it('blocks http(s) credential/query/ssh addresses before calling Gitea', async () => {
    const repo = await createBuiltinRepo()
    const cases: Array<[string, string]> = [
      ['ssh://git@github.com/acme/backup.git', 'gitea_push_mirror_scheme_unsupported'],
      ['https://user:pass@github.com/acme/backup.git', 'gitea_push_mirror_url_has_credentials'],
      ['https://github.com/acme/backup.git?token=1', 'gitea_push_mirror_url_invalid'],
      ['https://github.com', 'gitea_push_mirror_url_invalid'],
    ]
    for (const [url, code] of cases) {
      const result = await rpc('repo/pushMirrorAdd', {
        repoId: repo.id,
        url,
        username: 'user',
        token: TOKEN,
      })
      expect(result.status).toBe(400)
      expect(result.body.code).toBe(code)
    }
    expect(fake.requestsMatching('POST', '/push_mirrors')).toHaveLength(0)
  })

  it('maps the Gitea SSRF 401 to target_blocked and audits the failure', async () => {
    const repo = await createBuiltinRepo()
    fake.pushMirrorCreateStatus = 401
    const result = await rpc('repo/pushMirrorAdd', {
      repoId: repo.id,
      url: 'http://127.0.0.1:3000/acme/backup.git',
      username: 'user',
      token: TOKEN,
    })
    expect(result.status).toBe(400)
    expect(result.body.code).toBe('gitea_push_mirror_target_blocked')
    const failures = await auditRows('repo/pushMirrorAdd', 'failure')
    expect(failures).toHaveLength(1)
    expect(failures[0]?.errorCode).toBe('gitea_push_mirror_target_blocked')
  })

  it('refuses to add to an archived Gitea repo', async () => {
    const repo = await createBuiltinRepo()
    repo.giteaRepo.archived = true
    const result = await rpc('repo/pushMirrorAdd', {
      repoId: repo.id,
      url: URL_A,
      username: 'user',
      token: TOKEN,
    })
    expect(result.status).toBe(409)
    expect(result.body.code).toBe('gitea_push_mirror_repo_archived')
    expect(fake.requestsMatching('POST', '/push_mirrors')).toHaveLength(0)
  })
})

describe('repo/pushMirrorDelete', () => {
  it('deletes only the requested mirror and audits url/remoteName without token', async () => {
    const repo = await createBuiltinRepo()
    const first = fake.addPushMirror(repo.giteaRepo, {
      remoteAddress: URL_A,
      remotePassword: TOKEN,
    })
    fake.addPushMirror(repo.giteaRepo, { remoteAddress: URL_B })

    const result = await rpc('repo/pushMirrorDelete', {
      repoId: repo.id,
      remoteName: first.remoteName,
    })
    expect(result.status).toBe(200)
    const mirrors = result.body.mirrors as Array<Record<string, unknown>>
    expect(mirrors.map((mirror) => mirror.remoteName)).toEqual(['remote_2'])
    expect(fake.pushMirrors.get(repo.giteaRepo.id)?.map((mirror) => mirror.remoteName)).toEqual([
      'remote_2',
    ])
    expect(fake.requestsMatching('DELETE', `/push_mirrors/${first.remoteName}`)).toHaveLength(1)

    const audits = await auditRows('repo/pushMirrorDelete')
    expect(audits).toHaveLength(1)
    expect(audits[0]?.before).toEqual({ url: URL_A, remoteName: first.remoteName })
    expect(JSON.stringify(audits[0]?.before)).not.toContain(TOKEN)
  })

  it('treats a missing remote_name as already deleted and does not send DELETE', async () => {
    const repo = await createBuiltinRepo()
    fake.addPushMirror(repo.giteaRepo, { remoteAddress: URL_A })
    const before = fake.requestsMatching('DELETE', '/push_mirrors/').length
    const result = await rpc('repo/pushMirrorDelete', {
      repoId: repo.id,
      remoteName: 'remote_missing',
    })
    expect(result.status).toBe(200)
    expect(fake.requestsMatching('DELETE', '/push_mirrors/')).toHaveLength(before)
    expect((result.body.mirrors as unknown[]).length).toBe(1)
    expect(await auditRows('repo/pushMirrorDelete')).toHaveLength(0)
  })
})

describe('repo/pushMirrorSync', () => {
  it('returns immediately, queues a second run, and exposes syncing/syncPending', async () => {
    const repo = await createBuiltinRepo()
    fake.addPushMirror(repo.giteaRepo, { remoteAddress: URL_A })
    fake.pushMirrorSyncDelayMs = 1_000

    const started = await rpc('repo/pushMirrorSync', { repoId: repo.id })
    expect(started.status).toBe(200)
    expect(started.body).toEqual({ started: true, queued: false })

    const during = await mirrorView(repo.id)
    expect(during).toMatchObject({ syncing: true, syncPending: false })

    const queued = await rpc('repo/pushMirrorSync', { repoId: repo.id })
    expect(queued.body).toEqual({ started: false, queued: true })
    expect(await mirrorView(repo.id)).toMatchObject({ syncing: true, syncPending: true })

    await awaitPushMirrorSyncs()
    expect(fake.requestsMatching('POST', '/push_mirrors-sync').length).toBeGreaterThanOrEqual(2)
    expect(await mirrorView(repo.id)).toMatchObject({ syncing: false, syncPending: false })
  })

  it('treats Gitea 422 as per-mirror failure, not a global failure', async () => {
    const repo = await createBuiltinRepo()
    fake.addPushMirror(repo.giteaRepo, {
      remoteAddress: URL_A,
      lastError: 'remote: error: hook declined to update refs/pull/1/head',
    })
    fake.addPushMirror(repo.giteaRepo, { remoteAddress: URL_B })

    const result = await rpc('repo/pushMirrorSync', { repoId: repo.id })
    expect(result.body).toEqual({ started: true, queued: false })
    await awaitPushMirrorSyncs()

    const view = await mirrorView(repo.id)
    expect(view.repoMissing).toBe(false)
    const mirrors = view.mirrors as Array<Record<string, unknown>>
    expect(mirrors[0]).toMatchObject({
      status: 'failed',
      error: { code: 'push_mirror_target_has_pr' },
    })
    expect(mirrors[1]).toMatchObject({ status: 'ok', error: null })
    expect(typeof mirrors[0]?.lastAttemptAt).toBe('number')
  })

  it('does not fake success when the sync request fails', async () => {
    const repo = await createBuiltinRepo()
    fake.addPushMirror(repo.giteaRepo, { remoteAddress: URL_A })
    fake.pushMirrorSyncStatus = 500

    const result = await rpc('repo/pushMirrorSync', { repoId: repo.id })
    expect(result.body).toEqual({ started: true, queued: false })
    await awaitPushMirrorSyncs()

    const view = await mirrorView(repo.id)
    expect(view).toMatchObject({ syncing: false, syncPending: false })
    const mirrors = view.mirrors as Array<Record<string, unknown>>
    expect(mirrors[0]).toMatchObject({ status: 'pending', lastAttemptAt: null, error: null })
  })

  it('refuses to sync when no mirror is configured', async () => {
    const repo = await createBuiltinRepo()
    const result = await rpc('repo/pushMirrorSync', { repoId: repo.id })
    expect(result.status).toBe(409)
    expect(result.body.code).toBe('gitea_push_mirror_not_configured')
  })
})

describe('permissions', () => {
  it('lets team members use the tab but rejects strangers and agent credentials', async () => {
    const repo = await createBuiltinRepo()
    expect((await rpc('repo/pushMirrorGet', { repoId: repo.id }, peerToken)).status).toBe(200)
    const denied = await rpc('repo/pushMirrorGet', { repoId: repo.id }, strangerToken)
    expect(denied.status).toBe(403)
    expect(denied.body.code).toBe('PermissionDenied')

    const agent = await app.request('/api/repo/pushMirrorGet', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Computer 1.${'A'.repeat(43)}`,
        'x-beecodeai-caller-session-id': '1',
      },
      body: JSON.stringify({ repoId: repo.id }),
    })
    // pushMirror* 的 audience 已放开给 Agent（human-or-agent），由方法策略的 gate 要求人类或特权。
    // 这里是伪造的 Computer 凭证，认证阶段就按无效凭证拒绝。
    expect(agent.status).toBe(401)
    expect(((await agent.json()) as Record<string, unknown>).code).toBe('ComputerTokenInvalid')
    expect(METHOD_POLICY['repo/pushMirrorGet']).toEqual({
      audience: 'human-or-agent',
      gate: 'human-or-privileged',
    })
  })
})

describe('repo/delete fail-closed on push mirrors', () => {
  async function repoWithMirror(): Promise<{ id: number; giteaRepo: FakeGiteaRepo }> {
    const repo = await createBuiltinRepo()
    fake.addPushMirror(repo.giteaRepo, { remoteAddress: URL_A })
    return repo
  }

  it('aborts the DB delete when a mirror cannot be deleted', async () => {
    const repo = await repoWithMirror()
    fake.pushMirrorDeleteStatus = 500
    const blocked = await rpc('repo/delete', { id: repo.id })
    expect(blocked.status).toBe(409)
    expect(blocked.body.code).toBe('gitea_push_mirror_stop_failed')
    expect(String(blocked.body.message)).toContain('代码同步「github.com」停止失败')
    expect(String(blocked.body.message)).toContain('代码库未删除')
    expect((await rpc('repo/get', { id: repo.id })).status).toBe(200)

    fake.pushMirrorDeleteStatus = null
    const deleted = await rpc('repo/delete', { id: repo.id })
    expect(deleted.status).toBe(200)
    expect(fake.pushMirrors.get(repo.giteaRepo.id) ?? []).toEqual([])
    expect((await rpc('repo/get', { id: repo.id })).status).toBe(404)
  })

  it('aborts when Gitea is unreachable', async () => {
    const repo = await repoWithMirror()
    setConfigEnv('http://127.0.0.1:1')
    const blocked = await rpc('repo/delete', { id: repo.id })
    expect(blocked.status).toBe(409)
    expect(String(blocked.body.message)).toContain('无法连接 Gitea')
    expect((await rpc('repo/get', { id: repo.id })).status).toBe(200)
  })

  it('aborts when the service token is invalid', async () => {
    const repo = await repoWithMirror()
    // 服务令牌对 push_mirrors 端点失效（Gitea 返回 401）。
    fake.pushMirrorListStatus = 401
    const blocked = await rpc('repo/delete', { id: repo.id })
    expect(blocked.status).toBe(409)
    expect(String(blocked.body.message)).toContain('服务令牌无效')
    expect((await rpc('repo/get', { id: repo.id })).status).toBe(200)
  })

  it('aborts when the mirror feature is disabled (push_mirrors 404 on an existing repo)', async () => {
    const repo = await repoWithMirror()
    fake.pushMirrorListStatus = 404
    const blocked = await rpc('repo/delete', { id: repo.id })
    expect(blocked.status).toBe(409)
    expect(String(blocked.body.message)).toContain('镜像功能已关闭')
    expect((await rpc('repo/get', { id: repo.id })).status).toBe(200)
  })

  it('aborts when the Gitea repo is archived', async () => {
    const repo = await repoWithMirror()
    repo.giteaRepo.archived = true
    fake.pushMirrorListStatus = null
    const blocked = await rpc('repo/delete', { id: repo.id })
    expect(blocked.status).toBe(409)
    expect(String(blocked.body.message)).toContain('已归档')
    expect((await rpc('repo/get', { id: repo.id })).status).toBe(200)
  })

  it('treats a missing Gitea repo as already stopped and continues the delete', async () => {
    const repo = await createBuiltinRepo()
    fake.repos.delete(repo.giteaRepo.id)
    const deleted = await rpc('repo/delete', { id: repo.id })
    expect(deleted.status).toBe(200)
    expect((await rpc('repo/get', { id: repo.id })).status).toBe(404)
  })

  it('aborts the delete when Gitea is not configured', async () => {
    const repo = await repoWithMirror()
    setConfigEnv('')
    const blocked = await rpc('repo/delete', { id: repo.id })
    expect(blocked.status).toBe(409)
    expect(blocked.body.code).toBe('gitea_push_mirror_stop_failed')
    // 配置不可用要指向「去修配置」，不能是「去 Gitea 删镜像」。
    expect(String(blocked.body.message)).toContain('Gitea 配置不可用')
    expect((await rpc('repo/get', { id: repo.id })).status).toBe(200)
  })

  it('aborts the delete when the Gitea URL is invalid', async () => {
    const repo = await repoWithMirror()
    setConfigEnv('not-a-url')
    const blocked = await rpc('repo/delete', { id: repo.id })
    expect(blocked.status).toBe(409)
    expect(blocked.body.code).toBe('gitea_push_mirror_stop_failed')
    expect(String(blocked.body.message)).toContain('Gitea 配置不可用')
    expect((await rpc('repo/get', { id: repo.id })).status).toBe(200)
  })
})

describe('team/delete fail-closed on push mirrors', () => {
  async function teamWithSoftDeletedMirror(): Promise<{
    teamId: number
    giteaRepo: FakeGiteaRepo
  }> {
    const giteaRepo = fake.createRepo('team-dead-repo')
    const now = Date.now()
    const [team] = await target.database.orm
      .insert(teams)
      .values({
        ownerUserId: ownerId,
        name: '待删镜像团队',
        description: null,
        createdAt: now,
        updatedAt: now,
      })
      .returning({ id: teams.id })
    if (!team) throw new Error('team insert failed')
    const id = Number(team.id)
    await target.database.orm.insert(repos).values({
      teamId: id,
      name: '已删库 #1',
      repoType: 'builtin_gitea',
      giteaRepoId: giteaRepo.id,
      giteaRepoName: giteaRepo.name,
      deletedAt: now,
      createdAt: now,
      updatedAt: now,
    })
    fake.addPushMirror(giteaRepo, { remoteAddress: URL_A })
    return { teamId: id, giteaRepo }
  }

  it('aborts the team delete on mirror failure, then stops mirrors and deletes', async () => {
    const { teamId: id, giteaRepo } = await teamWithSoftDeletedMirror()
    fake.pushMirrorDeleteStatus = 500
    const blocked = await rpc('team/delete', { id })
    expect(blocked.status).toBe(409)
    expect(blocked.body.code).toBe('gitea_push_mirror_stop_failed')
    expect(String(blocked.body.message)).toContain('团队未删除')
    expect((await rpc('team/get', { id })).status).toBe(200)

    fake.pushMirrorDeleteStatus = null
    const deleted = await rpc('team/delete', { id })
    expect(deleted.status).toBe(200)
    expect(fake.pushMirrors.get(giteaRepo.id) ?? []).toEqual([])
    expect((await rpc('team/get', { id })).status).toBe(404)
  })
})

describe('team/delete 与已归档仓库（3.10）', () => {
  it('库已软删 + Gitea 已归档：按已停止处理，团队删除成功', async () => {
    const repo = await createBuiltinRepo('已删归档库')
    expect((await rpc('repo/delete', { id: repo.id })).status).toBe(200)
    // 模拟后台收敛：停完镜像后把 Gitea 仓库归档。
    repo.giteaRepo.archived = true
    const deleted = await rpc('team/delete', { id: teamId })
    expect(deleted.status).toBe(200)
    expect((await rpc('team/get', { id: teamId })).status).toBe(404)
  })

  it('库还活着 + Gitea 已归档：删团队先被「仍有代码库」挡住；删库仍 fail-closed', async () => {
    const repo = await createBuiltinRepo('活归档库')
    repo.giteaRepo.archived = true
    // 活库时删团队根本到不了停镜像：先被「团队下仍有代码库」拒绝。
    const blocked = await rpc('team/delete', { id: teamId })
    expect(blocked.status).toBe(409)
    expect(blocked.body.code).toBe('TeamHasRepos')
    // 活库归档的 fail-closed 走 repo/delete（repoDeleted 传 false），语义不变。
    const archiveBlocked = await rpc('repo/delete', { id: repo.id })
    expect(archiveBlocked.status).toBe(409)
    expect(String(archiveBlocked.body.message)).toContain('已归档')
    expect((await rpc('team/get', { id: teamId })).status).toBe(200)
  })
})
