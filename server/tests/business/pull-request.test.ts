import { mkdtempSync, rmSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { buildApp } from '../../src/app-builder.js'
import { computerTokenHash } from '../../src/computer-token.js'
import type { ServerDatabase } from '../../src/db/database.js'
import { createServerDependencies, type ServerDependencies } from '../../src/dependencies.js'
import { toNodeHandler } from '../../src/http-bridge.js'
import { createRouter } from '../../src/router-setup.js'
import { createTestDaemonTransport, setTestDaemonEndpoint } from '../fixtures/daemon-transport.js'
import { humanHeaders, seedHumanSession } from '../fixtures/human-session.js'
import { type OpenTestDatabase, openTestDatabase } from '../fixtures/postgres.js'
import { encryptSeededSecrets } from '../fixtures/secrets.js'

let root: string, base: string, daemonBase: string
let db: ServerDatabase, api: Server, daemon: Server, deps: ServerDependencies
let target: OpenTestDatabase
let humanToken: string
const computerToken = '1.AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA'
const calls: Array<{ path: string; body: unknown }> = []
// 合并成功会异步唤醒任务会话（额外的 session/ensure 及其失败重试），与本文件断言的合并决策
// 序列无关；只比较合并路径的调用，避免断言与后台唤醒赛跑。
const mergePathCalls = () =>
  calls.map((c) => c.path).filter((p) => p.startsWith('/api/daemon/pullRequest/'))
let baseLabel = 'feature/base'
let mergeDelayMs = 0
let merged = false
let closed = false
let statusClosed = false
let statusMerged = false
let mergeSnapshotOpen = false
let mergeCliSucceeded = true
let mergeCliFailureReason: string | null = null
let mergeDiagnostic: string | null = null
let summaryUnavailable = false
let changedFileCount = 5
let deletedFileCount = 1
let addedLineCount = 72
let deletedLineCount = 9
let lowerBoundFields: string[] = []
let daemonFailure:
  | { path: string; status: number; code: string; message: string; data?: unknown }
  | undefined
let listResult: Record<string, unknown> = { items: [], hasMore: false }
const snapshot = () => ({
  title: 'PR title',
  body: 'PR body',
  state: merged ? 'merged' : 'open',
  author: 'dev',
  isDraft: false,
  head: { label: 'feature/head', sha: 'abc' },
  base: { label: baseLabel },
  updatedAt: 10,
  mergeable: !merged,
  mergeState: merged ? 'terminal' : 'mergeable',
  mergeConditions: [],
  changeSummary: summaryUnavailable
    ? { status: 'unavailable', reason: 'GitLab 变更统计失败：500 Internal Server Error' }
    : {
        status: 'available',
        commitCount: 2,
        changedFileCount,
        deletedFileCount,
        addedLineCount,
        deletedLineCount,
        lowerBoundFields,
      },
})
const closedSnapshot = () => ({
  ...snapshot(),
  state: 'closed',
  mergeable: false,
  mergeState: 'terminal',
  mergeConditions: [],
})
beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), 'pull-request-'))
  calls.length = 0
  merged = false
  closed = false
  statusClosed = false
  statusMerged = false
  mergeSnapshotOpen = false
  mergeCliSucceeded = true
  mergeCliFailureReason = null
  mergeDiagnostic = null
  mergeDelayMs = 0
  baseLabel = 'feature/base'
  summaryUnavailable = false
  changedFileCount = 5
  deletedFileCount = 1
  addedLineCount = 72
  deletedLineCount = 9
  lowerBoundFields = []
  daemonFailure = undefined
  listResult = { items: [], hasMore: false }
  daemon = createServer(async (req, res) => {
    const chunks: Buffer[] = []
    for await (const c of req) chunks.push(Buffer.from(c))
    const body = JSON.parse(Buffer.concat(chunks).toString() || '{}')
    calls.push({ path: req.url ?? '', body })
    if (daemonFailure?.path === req.url) {
      res.writeHead(daemonFailure.status, { 'content-type': 'application/json' })
      res.end(
        JSON.stringify({
          code: daemonFailure.code,
          message: daemonFailure.message,
          ...(daemonFailure.data === undefined ? {} : { data: daemonFailure.data }),
        }),
      )
      return
    }
    let result: unknown
    if (req.url === '/api/daemon/pullRequest/view')
      result = statusClosed || closed ? closedSnapshot() : snapshot()
    else if (req.url === '/api/daemon/pullRequest/create')
      result = { canonicalUrl: 'https://github.com/acme/repo/pull/42' }
    else if (req.url === '/api/daemon/pullRequest/list') result = listResult
    else if (req.url === '/api/daemon/pullRequest/status')
      result = {
        state: statusClosed ? 'closed' : statusMerged || merged ? 'merged' : 'open',
        base: { label: baseLabel },
      }
    else if (req.url === '/api/daemon/pullRequest/close') {
      closed = true
      result = closedSnapshot()
    } else if (req.url === '/api/daemon/pullRequest/update') {
      result = {
        ...snapshot(),
        title: typeof body.title === 'string' ? body.title : snapshot().title,
        body: typeof body.body === 'string' ? body.body : snapshot().body,
      }
    } else if (req.url === '/api/daemon/pullRequest/merge') {
      if (mergeDelayMs > 0) await new Promise((resolve) => setTimeout(resolve, mergeDelayMs))
      merged = true
      result = {
        outcome: mergeCliSucceeded ? 'merged' : 'not_merged',
        cliSucceeded: mergeCliSucceeded,
        cliFailureReason: mergeCliFailureReason,
        diagnostic: mergeDiagnostic,
        snapshot: mergeSnapshotOpen ? { ...snapshot(), state: 'open' } : snapshot(),
      }
    } else {
      res.writeHead(404, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ code: 'MethodNotFound', message: 'missing' }))
      return
    }
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify(result))
  })
  await new Promise<void>((r) => daemon.listen(0, '127.0.0.1', r))
  const da = daemon.address()
  if (!da || typeof da === 'string') throw new Error()
  daemonBase = `http://127.0.0.1:${da.port}`
  target = await openTestDatabase('pull_request')
  db = target.database
  humanToken = await seedHumanSession(db, 'pull-request')
  await target.client.query(
    `INSERT INTO "computers" ("id","ownerUserId","name","tokenHash","lastSeenAt","createdAt","updatedAt") VALUES (1,(SELECT "id" FROM "users" LIMIT 1),'C',$1,$2,1,1)`,
    [computerTokenHash(computerToken), Date.now()],
  )
  setTestDaemonEndpoint(1, daemonBase)
  await encryptSeededSecrets(target.database.orm)
  await target.client.query(`
    INSERT INTO "agents" ("id","name","computerId","runtimeType","createdAt","updatedAt") VALUES (1,'Agent 1',1,'claude',1,1);
    INSERT INTO "repos" ("id","name","repoType","gitUrl","createdAt","updatedAt") VALUES (1,'Repo 1','git','https://github.com/acme/repo.git',1,1),(2,'Other','git','https://github.com/acme/other.git',1,1);
    INSERT INTO "tasks" ("id","repoId","title","status","agentIds","executorAgentId","ownerUserId","createdAt","updatedAt") VALUES (1,1,'T','open','[1]'::jsonb,1,(SELECT "id" FROM "users" LIMIT 1),1,1);
    INSERT INTO "sessions" ("id","taskId","agentId","computerId","desiredState","createdAt","updatedAt") VALUES (1,1,1,1,'active',1,1);
  `)
  await target.syncIdentities()
  deps = createServerDependencies(db, {
    daemonTransport: createTestDaemonTransport(db),
    publicUrl: 'https://center.test',
    daemonTimeoutMs: 2_000,
  })
  const app = buildApp({
    deps,
    router: createRouter(),
  })
  api = createServer(toNodeHandler(app, deps))
  await new Promise<void>((r) => api.listen(0, '127.0.0.1', r))
  const ad = api.address()
  if (!ad || typeof ad === 'string') throw new Error()
  base = `http://127.0.0.1:${ad.port}`
})
afterEach(async () => {
  await new Promise<void>((r) => api.close(() => r()))
  await new Promise<void>((r) => daemon.close(() => r()))
  await deps.coordinator.stop()
  await target.cleanup()
  rmSync(root, { recursive: true, force: true })
})
async function rpc(method: string, params: unknown, asAgent: boolean | number = false) {
  const response = await fetch(`${base}/api/${method}`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      ...(asAgent
        ? {
            authorization: `Computer ${computerToken}`,
            'x-beecodeai-caller-session-id': String(typeof asAgent === 'number' ? asAgent : 1),
          }
        : humanHeaders(humanToken)),
    },
    body: JSON.stringify(params),
  })
  return { response, body: (await response.json()) as Record<string, unknown> }
}
const url = 'https://github.com/acme/repo/pull/42?x=1#fragment'
const ref = {
  platform: 'github',
  host: 'github.com',
  repositoryPath: 'acme/repo',
  number: 42,
  canonicalUrl: 'https://github.com/acme/repo/pull/42',
}

it('validates Task/Repo/session relationships, calls exact execution endpoint and stores only snapshot', async () => {
  const result = await rpc('pullRequest/view', { taskId: 1, url })
  expect(result.response.status).toBe(200)
  expect(calls).toEqual([
    {
      path: '/api/daemon/pullRequest/view',
      body: { sessionId: 1, ref },
    },
  ])
  expect(
    await target.one('SELECT "canonicalUrl","repositoryPath","state" FROM "pullRequests"'),
  ).toEqual({
    canonicalUrl: 'https://github.com/acme/repo/pull/42',
    repositoryPath: 'acme/repo',
    state: 'open',
  })
  expect(await target.one('SELECT count(*)::int AS n FROM "taskEvents"')).toEqual({ n: 0 })
})

it('creates a PR in the caller Session repo, stores the snapshot and takes no taskId input', async () => {
  const result = await rpc(
    'pullRequest/create',
    { title: 'Add feature', body: 'body', draft: false },
    true,
  )
  expect(result.response.status).toBe(200)
  expect(result.body).toEqual({
    canonicalUrl: 'https://github.com/acme/repo/pull/42',
    snapshot: expect.objectContaining({ title: 'PR title', state: 'open' }),
  })
  expect(calls).toEqual([
    {
      path: '/api/daemon/pullRequest/create',
      body: { sessionId: 1, title: 'Add feature', body: 'body', draft: false },
    },
    { path: '/api/daemon/pullRequest/view', body: { sessionId: 1, ref } },
  ])
  expect(await target.one('SELECT "state" FROM "pullRequests"')).toEqual({ state: 'open' })
})

it('keeps the created PR URL when the follow-up snapshot refresh fails', async () => {
  daemonFailure = {
    path: '/api/daemon/pullRequest/view',
    status: 500,
    code: 'PullRequestViewFailed',
    message: 'view failed',
  }
  const result = await rpc('pullRequest/create', { title: 'Add feature', draft: true }, true)
  expect(result.response.status).toBe(200)
  expect(result.body).toEqual({
    canonicalUrl: 'https://github.com/acme/repo/pull/42',
    snapshot: null,
  })
  expect(await target.one('SELECT count(*)::int AS n FROM "pullRequests"')).toEqual({ n: 0 })
})

it('rejects Human pullRequest/create because create is Session-scoped', async () => {
  const result = await rpc('pullRequest/create', { title: 'Add feature', draft: false })
  expect(result.response.status).toBe(401)
  expect(result.body.code).toBe('AuthenticationRequired')
  expect(calls).toEqual([])
})

it('rejects a malformed pullRequest/create request', async () => {
  const result = await rpc('pullRequest/create', { title: '', draft: false }, true)
  expect(result.response.status).toBe(400)
  expect(result.body.code).toBe('InvalidParams')
  expect(calls).toEqual([])
})

it('creates a PR in another readable repository with repoId and the configured base branch', async () => {
  await target.client.query(
    `INSERT INTO "repos" ("id","name","repoType","gitUrl","branch","createdAt","updatedAt") VALUES (10,'CreateOther','git','https://github.com/acme/other.git','main',1,1)`,
  )
  const result = await rpc(
    'pullRequest/create',
    { title: 'Add feature', repoId: 10, head: 'feature', draft: false },
    true,
  )
  expect(result.response.status).toBe(200)
  expect(calls[0]).toEqual({
    path: '/api/daemon/pullRequest/create',
    body: {
      sessionId: 1,
      title: 'Add feature',
      head: 'feature',
      base: 'main',
      target: { host: 'github.com', repositoryPath: 'acme/other' },
      draft: false,
    },
  })
})

it('uses --base over the target repository branch when both are provided', async () => {
  await target.client.query(
    `INSERT INTO "repos" ("id","name","repoType","gitUrl","branch","createdAt","updatedAt") VALUES (10,'CreateOther','git','https://github.com/acme/other.git','main',1,1)`,
  )
  await rpc(
    'pullRequest/create',
    { title: 'T', repoId: 10, head: 'feature', base: 'develop', draft: false },
    true,
  )
  expect(calls[0]?.body).toMatchObject({ base: 'develop', head: 'feature' })
})

it('rejects repoId without head before contacting the daemon', async () => {
  await target.client.query(
    `INSERT INTO "repos" ("id","name","repoType","gitUrl","branch","createdAt","updatedAt") VALUES (10,'CreateOther','git','https://github.com/acme/other.git','main',1,1)`,
  )
  const result = await rpc('pullRequest/create', { title: 'T', repoId: 10, draft: false }, true)
  expect(result.response.status).toBe(400)
  expect(result.body.code).toBe('InvalidParams')
  expect(calls).toEqual([])
})

it('returns 400 when the target repository has no configured base branch', async () => {
  await target.client.query(
    `INSERT INTO "repos" ("id","name","repoType","gitUrl","createdAt","updatedAt") VALUES (11,'NoBranch','git','https://github.com/acme/nobranch.git',1,1)`,
  )
  const result = await rpc(
    'pullRequest/create',
    { title: 'T', repoId: 11, head: 'feature', draft: false },
    true,
  )
  expect(result.response.status).toBe(400)
  expect(result.body.message).toBe('请用 --base 指定目标分支')
  expect(calls).toEqual([])
})

it('returns 400 for empty and local_path repositories', async () => {
  await target.client.query(
    `INSERT INTO "repos" ("id","name","repoType","createdAt","updatedAt") VALUES (12,'Empty','empty',1,1), (13,'Local','local_path',1,1)`,
  )
  for (const repoId of [12, 13]) {
    const result = await rpc(
      'pullRequest/create',
      { title: 'T', repoId, head: 'feature', base: 'main', draft: false },
      true,
    )
    expect(result.response.status).toBe(400)
    expect(result.body.message).toBe('该代码库没有远端 Git 仓库，不能创建变更')
  }
  expect(calls).toEqual([])
})

it('returns 404 for deleted and system-team repositories', async () => {
  await target.client.query(
    `INSERT INTO "repos" ("id","name","repoType","gitUrl","branch","deletedAt","createdAt","updatedAt") VALUES (14,'Deleted','git','https://github.com/acme/deleted.git','main',1,1,1)`,
  )
  await target.client.query(
    `INSERT INTO "teams" ("id","ownerUserId","name","isSystem","createdAt","updatedAt") VALUES (9001,1,'system-create',true,1,1)`,
  )
  await target.client.query(
    `INSERT INTO "repos" ("id","name","repoType","gitUrl","branch","teamId","createdAt","updatedAt") VALUES (15,'SystemRepo','git','https://github.com/acme/system.git','main',9001,1,1)`,
  )
  for (const repoId of [14, 15]) {
    const result = await rpc(
      'pullRequest/create',
      { title: 'T', repoId, head: 'feature', base: 'main', draft: false },
      true,
    )
    expect(result.response.status).toBe(404)
    expect(result.body.code).toBe('ObjectNotFound')
  }
  expect(calls).toEqual([])
})

it('returns 403 when the caller cannot read the target repository', async () => {
  await target.client.query(
    `INSERT INTO "teams" ("id","ownerUserId","name","createdAt","updatedAt") VALUES (9002,999,'other-team',1,1)`,
  )
  await target.client.query(
    `INSERT INTO "repos" ("id","name","repoType","gitUrl","branch","teamId","createdAt","updatedAt") VALUES (16,'OtherTeam','git','https://github.com/acme/other-team.git','main',9002,1,1)`,
  )
  const result = await rpc(
    'pullRequest/create',
    { title: 'T', repoId: 16, head: 'feature', base: 'main', draft: false },
    true,
  )
  expect(result.response.status).toBe(403)
  expect(result.body.code).toBe('PermissionDenied')
  expect(calls).toEqual([])
})

it('preserves an unavailable change-summary reason in the public DTO', async () => {
  summaryUnavailable = true
  const result = await rpc('pullRequest/view', { taskId: 1, url })

  expect(result.response.status).toBe(200)
  expect(result.body.changeSummary).toEqual({
    status: 'unavailable',
    reason: 'GitLab 变更统计失败：500 Internal Server Error',
  })
})

it.each([
  ['pullRequest/view', '/api/daemon/pullRequest/view', 'UnsupportedPullRequestPlatform', 400],
  ['pullRequest/view', '/api/daemon/pullRequest/view', 'PullRequestViewFailed', 500],
  ['pullRequest/merge', '/api/daemon/pullRequest/status', 'PullRequestMergeFailed', 500],
] as const)('preserves public Daemon error %s from %s', async (method, path, code, status) => {
  daemonFailure = {
    path,
    status,
    code,
    message: `${code} detail`,
    data: { provider: 'github', exitCode: 1 },
  }
  const result = await rpc(method, { taskId: 1, url })
  expect(result.response.status).toBe(status)
  expect(result.body).toEqual({
    code,
    message: `${code} detail`,
    data: {
      provider: 'github',
      exitCode: 1,
      executionComputer: {
        computerId: 1,
        name: 'C',
        mode: 'session',
        source: 'executor_session',
      },
    },
  })
})

it('returns 404 with the daemon not-found message and execution identity', async () => {
  daemonFailure = {
    path: '/api/daemon/pullRequest/view',
    status: 404,
    code: 'PullRequestNotFound',
    message: '变更不存在，可能还没有创建，或执行电脑上的平台账号没有访问权限',
    data: { platform: 'gitea', reason: 'not_found', diagnostic: 'not found' },
  }
  const result = await rpc('pullRequest/view', { taskId: 1, url })
  expect(result.response.status).toBe(404)
  expect(result.body).toEqual({
    code: 'PullRequestNotFound',
    message: '变更不存在，可能还没有创建，或执行电脑上的平台账号没有访问权限',
    data: {
      platform: 'gitea',
      reason: 'not_found',
      diagnostic: 'not found',
      executionComputer: {
        computerId: 1,
        name: 'C',
        mode: 'session',
        source: 'executor_session',
      },
    },
  })
})

it('uses the owned executor Session, then the only owned online Computer in global mode', async () => {
  expect(
    (await rpc('pullRequest/view', { taskId: 1, url: 'https://example.com/x/1' })).body.code,
  ).toBe('InvalidParams')
  expect(
    (
      await rpc('pullRequest/view', {
        taskId: 1,
        url: 'https://github.com/acme/other/pull/1',
      })
    ).response.status,
  ).toBe(200)
  await target.client.query(
    `UPDATE "sessions" SET "desiredState"='ended',"desiredReason"='close',"desiredEndedAt"=2 WHERE "id"=1`,
  )
  expect((await rpc('pullRequest/view', { taskId: 1, url })).response.status).toBe(200)
  expect(calls).toMatchObject([{ body: { sessionId: 1 } }, { body: { ref } }])
})

it('never uses another Human executor Session and falls back to the current Human Computer', async () => {
  await target.client.query(
    `INSERT INTO "users" ("account","displayName","status","passwordHash","createdAt","updatedAt") VALUES ('other@example.test','Other','active','x',1,1)`,
  )
  await target.client.query(
    `UPDATE "computers" SET "ownerUserId"=(SELECT "id" FROM "users" WHERE "account"='other@example.test') WHERE "id"=1`,
  )
  await target.client.query(
    `INSERT INTO "computers" ("id","ownerUserId","name","tokenHash","lastSeenAt","createdAt","updatedAt")
     VALUES (2,(SELECT "userId" FROM "authSessions" LIMIT 1),'Mine',decode('332782e292b98b96e937cc2b863d423fb63f7f9056adb9972ca5dd1c21a033d1','hex'),$1,1,1)`,
    [Date.now()],
  )
  setTestDaemonEndpoint(2, daemonBase)
  await encryptSeededSecrets(target.database.orm)
  const result = await rpc('pullRequest/view', { taskId: 1, url })
  expect(result.response.status).toBe(200)
  expect(result.body.executionComputer).toEqual({
    computerId: 2,
    name: 'Mine',
    mode: 'global',
    source: 'only_online',
  })
  expect(calls).toMatchObject([{ body: { ref } }])
})

it('requires a choice for multiple owned online Computers and persists the explicit user choice', async () => {
  await target.client.query(
    `UPDATE "sessions" SET "desiredState"='ended',"desiredReason"='close',"desiredEndedAt"=2 WHERE "id"=1`,
  )
  await target.client.query(
    `INSERT INTO "computers" ("id","ownerUserId","name","tokenHash","lastSeenAt","createdAt","updatedAt")
     VALUES (2,(SELECT "userId" FROM "authSessions" LIMIT 1),'Second',decode('332782e292b98b96e937cc2b863d423fb63f7f9056adb9972ca5dd1c21a033d1','hex'),$1,1,1)`,
    [Date.now()],
  )
  setTestDaemonEndpoint(2, daemonBase)
  await encryptSeededSecrets(target.database.orm)

  const required = await rpc('pullRequest/view', { taskId: 1, url })
  expect(required.response.status).toBe(409)
  expect(required.body).toMatchObject({
    code: 'PullRequestComputerRequired',
    data: { reason: 'multiple_online' },
  })
  expect(calls).toEqual([])

  const listed = await rpc('pullRequest/listComputers', { taskId: 1 })
  expect(listed.response.status).toBe(200)
  expect(listed.body).toMatchObject({
    recentComputerId: null,
    items: [
      { computerId: 1, name: 'C', reachability: 'online', enrolled: true, recent: false },
      { computerId: 2, name: 'Second', reachability: 'online', enrolled: true, recent: false },
    ],
  })

  const selected = await rpc('pullRequest/view', { taskId: 1, url, computerId: 2 })
  expect(selected.body.executionComputer).toMatchObject({
    computerId: 2,
    source: 'explicit_selection',
  })
  const reused = await rpc('pullRequest/view', { taskId: 1, url })
  expect(reused.body.executionComputer).toMatchObject({
    computerId: 2,
    source: 'recent_selection',
  })
  expect(
    await target.one(
      'SELECT "lastPullRequestComputerId" AS "computerId" FROM "users" WHERE "id"=(SELECT "userId" FROM "authSessions" LIMIT 1)',
    ),
  ).toEqual({ computerId: 2 })
})

it('shares the user preference across repos and only writes it on explicit selection', async () => {
  // users.updatedAt 压到固定旧值，验证写入偏好会推进它（行级机械口径）
  await target.client.query(`UPDATE "users" SET "updatedAt"=1`)
  const userBefore = await target.one(
    'SELECT "updatedAt", "lastPullRequestComputerId" FROM "users" ORDER BY "id" LIMIT 1',
  )

  // task 1：本人 executor Session 自动归因，不写偏好
  const viaSession = await rpc('pullRequest/view', { taskId: 1, url })
  expect(viaSession.body.executionComputer).toMatchObject({
    computerId: 1,
    source: 'executor_session',
  })

  // task 2（repo 2，无 executor Session）：唯一在线自动 only_online，同样不写偏好
  await target.client.query(
    `INSERT INTO "tasks" ("id","repoId","title","status","agentIds","createdAt","updatedAt") VALUES (2,2,'T2','open','[1]'::jsonb,1,1)`,
  )
  const auto = await rpc('pullRequest/view', { taskId: 2, url })
  expect(auto.body.executionComputer).toMatchObject({ computerId: 1, source: 'only_online' })
  expect(
    await target.one(
      'SELECT "updatedAt", "lastPullRequestComputerId" FROM "users" ORDER BY "id" LIMIT 1',
    ),
  ).toEqual(userBefore)

  // 第二台在线 → 多台歧义 → 显式选择：写入用户全局偏好并推进 updatedAt
  await target.client.query(
    `INSERT INTO "computers" ("id","ownerUserId","name","tokenHash","lastSeenAt","createdAt","updatedAt")
     VALUES (2,(SELECT "id" FROM "users" LIMIT 1),'Second',decode('332782e292b98b96e937cc2b863d423fb63f7f9056adb9972ca5dd1c21a033d1','hex'),$1,1,1)`,
    [Date.now()],
  )
  setTestDaemonEndpoint(2, daemonBase)
  await encryptSeededSecrets(target.database.orm)
  const required = await rpc('pullRequest/view', { taskId: 2, url })
  expect(required.response.status).toBe(409)
  const selected = await rpc('pullRequest/view', { taskId: 2, url, computerId: 2 })
  expect(selected.body.executionComputer).toMatchObject({
    computerId: 2,
    source: 'explicit_selection',
  })
  const afterSelection = await target.one(
    'SELECT "updatedAt", "lastPullRequestComputerId" FROM "users" ORDER BY "id" LIMIT 1',
  )
  expect(afterSelection?.lastPullRequestComputerId).toBe(2)
  expect(Number(afterSelection?.updatedAt)).toBeGreaterThan(Number(userBefore?.updatedAt))

  // 跨 Repo：repo 1 的 task 无参数 view，直接复用用户全局偏好
  await target.client.query(
    `UPDATE "sessions" SET "desiredState"='ended',"desiredReason"='close',"desiredEndedAt"=2 WHERE "id"=1`,
  )
  const crossRepo = await rpc('pullRequest/view', { taskId: 1, url })
  expect(crossRepo.body.executionComputer).toMatchObject({
    computerId: 2,
    source: 'recent_selection',
  })
})

it('rejects cross-owner Human selection and Agent Computer override before Daemon calls', async () => {
  await target.client.query(
    `INSERT INTO "users" ("account","displayName","status","passwordHash","createdAt","updatedAt") VALUES ('other@example.test','Other','active','x',1,1)`,
  )
  await target.client.query(
    `INSERT INTO "computers" ("id","ownerUserId","name","tokenHash","lastSeenAt","createdAt","updatedAt")
     VALUES (2,(SELECT "id" FROM "users" WHERE "account"='other@example.test'),'Other',decode('332782e292b98b96e937cc2b863d423fb63f7f9056adb9972ca5dd1c21a033d1','hex'),$1,1,1)`,
    [Date.now()],
  )
  setTestDaemonEndpoint(2, daemonBase)
  await encryptSeededSecrets(target.database.orm)
  const human = await rpc('pullRequest/view', { taskId: 1, url, computerId: 2 })
  expect(human.response.status).toBe(409)
  expect(human.body).toMatchObject({
    code: 'PullRequestComputerUnavailable',
    data: { reason: 'not_owned' },
  })
  const listed = await rpc('pullRequest/listComputers', { taskId: 1 })
  expect(
    (listed.body.items as Array<{ computerId: number }>).map((item) => item.computerId),
  ).toEqual([1])
  const agent = await rpc('pullRequest/view', { taskId: 1, url, computerId: 1 }, true)
  expect(agent.response.status).toBe(400)
  expect(agent.body.code).toBe('InvalidParams')
  expect(calls).toEqual([])
})

it('rejects an ended agent context before any PR daemon request', async () => {
  await target.client.query(
    `UPDATE "sessions" SET "desiredState"='ended',"desiredReason"='agent_paused',"desiredEndedAt"=2 WHERE "id"=1`,
  )
  const result = await rpc('pullRequest/merge', { taskId: 1, url }, true)
  expect(result.response.status).toBe(404)
  expect(result.body.code).toBe('SessionNotFound')
  expect(calls).toEqual([])
})

it('rejects a caller Session that belongs to another Task', async () => {
  await target.client.query(`
    INSERT INTO "tasks" ("id","repoId","title","status","agentIds","executorAgentId","createdAt","updatedAt") VALUES (2,1,'Other task','open','[1]'::jsonb,1,1,1);
    INSERT INTO "sessions" ("id","taskId","agentId","computerId","desiredState","createdAt","updatedAt") VALUES (2,2,1,1,'active',1,1);
  `)
  const result = await rpc('pullRequest/view', { taskId: 1, url }, 2)
  expect(result.response.status).toBe(404)
  expect(result.body.code).toBe('SessionNotFound')
  expect(calls).toEqual([])
})

it('opens non-main merges to members and requires privilege for main', async () => {
  await target.client.query(`
    INSERT INTO "agents" ("id","name","computerId","runtimeType","createdAt","updatedAt") VALUES (2,'Agent 2',1,'claude',1,1);
    INSERT INTO "sessions" ("id","taskId","agentId","computerId","desiredState","createdAt","updatedAt") VALUES (2,1,2,1,'active',1,1);
    UPDATE "tasks" SET "executorAgentId"=2 WHERE "id"=1;
  `)
  // 非执行者的库成员 Agent：非主干可合（Boss 210717：非主干完全放开）
  baseLabel = 'feature/integration'
  merged = false
  calls.length = 0
  const memberMerge = await rpc('pullRequest/merge', { taskId: 1, url }, true)
  expect(memberMerge.response.status).toBe(200)
  expect(mergePathCalls()).toEqual([
    '/api/daemon/pullRequest/status',
    '/api/daemon/pullRequest/merge',
  ])

  // 主干需特权：非特权成员 Agent -> 403，不触达 daemon merge
  await target.client.query('UPDATE "tasks" SET "executorAgentId"=1 WHERE "id"=1')
  baseLabel = 'main'
  merged = false
  calls.length = 0
  expect((await rpc('pullRequest/merge', { taskId: 1, url }, true)).body.code).toBe(
    'PermissionDenied',
  )
  expect(mergePathCalls()).toEqual(['/api/daemon/pullRequest/status'])

  // 特权可合主干
  await target.client.query('UPDATE "tasks" SET "privilegedMode"=true WHERE "id"=1')
  merged = false
  calls.length = 0
  const mergedResult = await rpc('pullRequest/merge', { taskId: 1, url }, true)
  expect(mergedResult.response.status).toBe(200)
  expect(mergePathCalls().slice(-2)).toEqual([
    '/api/daemon/pullRequest/status',
    '/api/daemon/pullRequest/merge',
  ])
})

const DONE_PATCH_DENIED =
  '主干变更需要负责人合并；仅任务完成阶段的低风险小修复可由本任务 reviewer 合并'

async function seedDonePatchTask() {
  await target.client.query(`
    INSERT INTO "agents" ("id","name","computerId","runtimeType","createdAt","updatedAt") VALUES (2,'Agent 2',1,'claude',1,1);
    INSERT INTO "sessions" ("id","taskId","agentId","computerId","desiredState","createdAt","updatedAt") VALUES (2,1,2,1,'active',1,1);
    UPDATE "tasks" SET "workflowStage"='done',"executorAgentId"=2,"reviewerAgentId"=1 WHERE "id"=1;
  `)
}

it('lets the done-stage reviewer merge a small main-branch patch', async () => {
  await seedDonePatchTask()
  baseLabel = 'main'
  changedFileCount = 2
  deletedFileCount = 0
  addedLineCount = 12
  deletedLineCount = 3
  calls.length = 0

  const result = await rpc('pullRequest/merge', { taskId: 1, url }, true)

  expect(result.response.status).toBe(200)
  expect(result.body.outcome).toBe('merged')
  expect(mergePathCalls()).toEqual([
    '/api/daemon/pullRequest/status',
    '/api/daemon/pullRequest/view',
    '/api/daemon/pullRequest/merge',
  ])
  expect(
    await target.one(
      `SELECT count(*)::int AS n FROM "taskEvents" WHERE "type"='pull_request_merged'`,
    ),
  ).toEqual({ n: 1 })
})

it('lets the done-stage reviewer merge a patch whose deletions would exceed the old combined limit', async () => {
  await seedDonePatchTask()
  baseLabel = 'main'
  changedFileCount = 1
  deletedFileCount = 0
  addedLineCount = 25
  deletedLineCount = 6
  calls.length = 0

  const result = await rpc('pullRequest/merge', { taskId: 1, url }, true)

  expect(result.response.status).toBe(200)
  expect(result.body.outcome).toBe('merged')
  expect(mergePathCalls()).toEqual([
    '/api/daemon/pullRequest/status',
    '/api/daemon/pullRequest/view',
    '/api/daemon/pullRequest/merge',
  ])
})

it('lets the done-stage reviewer merge a patch at 30 added and 30 deleted lines', async () => {
  await seedDonePatchTask()
  baseLabel = 'main'
  changedFileCount = 3
  deletedFileCount = 0
  addedLineCount = 30
  deletedLineCount = 30
  calls.length = 0

  const result = await rpc('pullRequest/merge', { taskId: 1, url }, true)

  expect(result.response.status).toBe(200)
  expect(result.body.outcome).toBe('merged')
  expect(mergePathCalls()).toEqual([
    '/api/daemon/pullRequest/status',
    '/api/daemon/pullRequest/view',
    '/api/daemon/pullRequest/merge',
  ])
})

it('does not let a done-stage reviewer merge a patch from another repository', async () => {
  await seedDonePatchTask()
  baseLabel = 'main'
  changedFileCount = 2
  deletedFileCount = 0
  addedLineCount = 5
  deletedLineCount = 0
  calls.length = 0

  const result = await rpc(
    'pullRequest/merge',
    { taskId: 1, url: 'https://github.com/acme/other/pull/7' },
    true,
  )

  expect(result.response.status).toBe(403)
  expect(result.body).toMatchObject({ code: 'PermissionDenied', message: DONE_PATCH_DENIED })
  expect(calls.map((c) => c.path)).toEqual(['/api/daemon/pullRequest/status'])
})

it('keeps a done-stage patch with too many files with the owner', async () => {
  await seedDonePatchTask()
  baseLabel = 'main'
  changedFileCount = 4
  deletedFileCount = 0
  addedLineCount = 10
  deletedLineCount = 2
  calls.length = 0

  const result = await rpc('pullRequest/merge', { taskId: 1, url }, true)

  expect(result.response.status).toBe(403)
  expect(result.body).toMatchObject({ code: 'PermissionDenied', message: DONE_PATCH_DENIED })
  expect(calls.map((c) => c.path)).toEqual([
    '/api/daemon/pullRequest/status',
    '/api/daemon/pullRequest/view',
  ])
})

it('keeps a done-stage patch with too many added lines with the owner', async () => {
  await seedDonePatchTask()
  baseLabel = 'main'
  changedFileCount = 1
  deletedFileCount = 0
  addedLineCount = 31
  deletedLineCount = 0
  calls.length = 0

  const result = await rpc('pullRequest/merge', { taskId: 1, url }, true)

  expect(result.response.status).toBe(403)
  expect(result.body).toMatchObject({ code: 'PermissionDenied', message: DONE_PATCH_DENIED })
})

it('keeps a done-stage patch with too many deleted lines with the owner', async () => {
  await seedDonePatchTask()
  baseLabel = 'main'
  changedFileCount = 1
  deletedFileCount = 0
  addedLineCount = 0
  deletedLineCount = 31
  calls.length = 0

  const result = await rpc('pullRequest/merge', { taskId: 1, url }, true)

  expect(result.response.status).toBe(403)
  expect(result.body).toMatchObject({ code: 'PermissionDenied', message: DONE_PATCH_DENIED })
})

it('keeps a done-stage patch that deletes a file with the owner', async () => {
  await seedDonePatchTask()
  baseLabel = 'main'
  changedFileCount = 2
  deletedFileCount = 1
  addedLineCount = 5
  deletedLineCount = 0
  calls.length = 0

  const result = await rpc('pullRequest/merge', { taskId: 1, url }, true)

  expect(result.response.status).toBe(403)
  expect(result.body).toMatchObject({ code: 'PermissionDenied', message: DONE_PATCH_DENIED })
})

it('fails closed when done-stage patch statistics are unavailable or lower bounds', async () => {
  await seedDonePatchTask()
  baseLabel = 'main'
  changedFileCount = 2
  deletedFileCount = 0
  addedLineCount = 5
  deletedLineCount = 0

  lowerBoundFields = ['addedLineCount']
  calls.length = 0
  let result = await rpc('pullRequest/merge', { taskId: 1, url }, true)
  expect(result.response.status).toBe(403)
  expect(result.body).toMatchObject({ code: 'PermissionDenied', message: DONE_PATCH_DENIED })
  expect(calls.map((c) => c.path)).toEqual([
    '/api/daemon/pullRequest/status',
    '/api/daemon/pullRequest/view',
  ])

  summaryUnavailable = true
  calls.length = 0
  result = await rpc('pullRequest/merge', { taskId: 1, url }, true)
  expect(result.response.status).toBe(403)
  expect(result.body).toMatchObject({ code: 'PermissionDenied', message: DONE_PATCH_DENIED })
  expect(calls.map((c) => c.path)).toEqual([
    '/api/daemon/pullRequest/status',
    '/api/daemon/pullRequest/view',
  ])
})

it('does not let the done-stage executor merge its own patch', async () => {
  await seedDonePatchTask()
  baseLabel = 'main'
  changedFileCount = 2
  deletedFileCount = 0
  addedLineCount = 5
  deletedLineCount = 0
  calls.length = 0

  const result = await rpc('pullRequest/merge', { taskId: 1, url }, 2)

  expect(result.response.status).toBe(403)
  expect(result.body).toMatchObject({ code: 'PermissionDenied', message: DONE_PATCH_DENIED })
  expect(calls.map((c) => c.path)).toEqual(['/api/daemon/pullRequest/status'])
})

it('keeps the original main-branch denial outside the done stage', async () => {
  baseLabel = 'main'
  calls.length = 0

  const result = await rpc('pullRequest/merge', { taskId: 1, url }, true)

  expect(result.response.status).toBe(403)
  expect(result.body).toMatchObject({
    code: 'PermissionDenied',
    message: '目标分支 main 需要特权执行者',
  })
  expect(calls.map((c) => c.path)).toEqual(['/api/daemon/pullRequest/status'])
})

it('short-circuits an already merged pull request with a single status and view round trip', async () => {
  statusMerged = true
  merged = true
  const result = await rpc('pullRequest/merge', { taskId: 1, url })
  expect(result.response.status).toBe(200)
  expect(result.body.outcome).toBe('merged')
  expect(result.body.snapshot).toMatchObject({ state: 'merged' })
  expect(calls.map((c) => c.path)).toEqual([
    '/api/daemon/pullRequest/status',
    '/api/daemon/pullRequest/view',
  ])
  expect(await target.one('SELECT "state","lastRefreshedAt" FROM "pullRequests"')).toMatchObject({
    state: 'merged',
  })
  expect(await target.one('SELECT count(*)::int AS n FROM "taskEvents"')).toEqual({ n: 0 })
})

it('reports OutcomeUnknown when the merge result does not confirm the merged state', async () => {
  mergeSnapshotOpen = true
  const result = await rpc('pullRequest/merge', { taskId: 1, url })
  expect(result.response.status).toBe(504)
  expect(result.body.code).toBe('OutcomeUnknown')
  expect(calls.map((c) => c.path)).toEqual([
    '/api/daemon/pullRequest/status',
    '/api/daemon/pullRequest/merge',
  ])
})

it('reports PullRequestMergeFailed for definite CLI failures when the fresh state is open', async () => {
  mergeSnapshotOpen = true
  mergeCliSucceeded = false
  const definiteReasons = ['not_installed', 'unauthenticated', 'rejected'] as const

  for (const reason of definiteReasons) {
    merged = false
    mergeCliFailureReason = reason
    mergeDiagnostic = `${reason} diagnostic`
    const result = await rpc('pullRequest/merge', { taskId: 1, url })
    expect(result.response.status, reason).toBe(500)
    expect(result.body, reason).toMatchObject({
      code: 'PullRequestMergeFailed',
      data: {
        cliSucceeded: false,
        cliFailureReason: reason,
        diagnostic: `${reason} diagnostic`,
        executionComputer: { computerId: 1, name: 'C' },
      },
    })
  }
  expect(calls.map((c) => c.path)).toEqual(
    definiteReasons.flatMap(() => [
      '/api/daemon/pullRequest/status',
      '/api/daemon/pullRequest/merge',
    ]),
  )
})

it('keeps potentially dispatched merge failures as OutcomeUnknown', async () => {
  mergeSnapshotOpen = true
  mergeCliSucceeded = false
  const uncertainReasons = [
    'timeout',
    'unavailable',
    'output_overflow',
    'invalid_output',
    'unknown',
  ] as const

  for (const reason of uncertainReasons) {
    merged = false
    mergeCliFailureReason = reason
    mergeDiagnostic = `${reason} diagnostic`
    const result = await rpc('pullRequest/merge', { taskId: 1, url })
    expect(result.response.status, reason).toBe(504)
    expect(result.body, reason).toMatchObject({
      code: 'OutcomeUnknown',
      data: { cliSucceeded: false, cliFailureReason: reason },
    })
  }
})

it('uses the shared Daemon timeout for merge without a route override', async () => {
  mergeDelayMs = 3_000
  const result = await rpc('pullRequest/merge', { taskId: 1, url })
  expect(result.response.status).toBe(504)
  expect(result.body.code).toBe('OutcomeUnknown')
  // The daemon mock keeps sleeping past the Server timeout and then flips the
  // shared `merged` flag; wait it out so it cannot leak into a later test.
  await new Promise((resolve) => setTimeout(resolve, 3_100))
})

it('writes exactly one system success comment for concurrent confirmed merges', async () => {
  // 拉长 merge 延迟，确保两个并发请求的 status 都先于任一 merge 完成，避免测试替身的 merged 泄漏成竞态。
  mergeDelayMs = 500
  const published: Record<string, unknown>[] = []
  const projections: Record<string, unknown>[] = []
  deps.globalEvents.subscribe((event) => projections.push(event))
  deps.taskEvents.subscribe(1, (event) => published.push(event))
  const results = await Promise.all([
    rpc('pullRequest/merge', { taskId: 1, url }),
    rpc('pullRequest/merge', { taskId: 1, url }),
  ])
  expect(results.map((result) => result.response.status)).toEqual([200, 200])
  const events = await target.query(
    `SELECT "authorType","type","content" FROM "taskEvents" WHERE "type"='pull_request_merged'`,
  )
  expect(events).toHaveLength(1)
  expect(events[0]?.authorType).toBe('system')
  expect(events[0]?.content).toBe('变更已合并：[#42](https://github.com/acme/repo/pull/42)')
  expect(published).toHaveLength(1)
  expect(published[0]).toMatchObject({ type: 'pull_request_merged', taskId: 1 })
  expect(projections.filter((event) => event.type === 'task.updated')).toMatchObject([
    { type: 'task.updated', taskId: 1 },
  ])
  const timeline = await rpc('task/getEvents', { taskId: 1 })
  expect(timeline.body.items).toMatchObject([
    {
      type: 'pull_request_merged',
      content: '变更已合并：[#42](https://github.com/acme/repo/pull/42)',
      pullRequestLinks: [{ canonicalUrl: 'https://github.com/acme/repo/pull/42', state: 'merged' }],
    },
  ])
})

it('closes a pull request, stores the terminal snapshot and skips the close call when already closed', async () => {
  const first = await rpc('pullRequest/close', { taskId: 1, url }, true)
  expect(first.response.status).toBe(200)
  expect(first.body).toMatchObject({ state: 'closed', body: 'PR body' })
  expect(mergePathCalls()).toContain('/api/daemon/pullRequest/close')
  const stored = (await target.one(`SELECT "state" FROM "pullRequests" WHERE "canonicalUrl"=$1`, [
    ref.canonicalUrl,
  ])) as { state: string }
  expect(stored.state).toBe('closed')

  calls.length = 0
  statusClosed = true
  const second = await rpc('pullRequest/close', { taskId: 1, url }, true)
  expect(second.response.status).toBe(200)
  expect(second.body).toMatchObject({ state: 'closed' })
  expect(mergePathCalls()).toEqual([
    '/api/daemon/pullRequest/status',
    '/api/daemon/pullRequest/view',
  ])
})

it('updates only the requested fields and returns the read-back snapshot', async () => {
  const result = await rpc(
    'pullRequest/update',
    { taskId: 1, url, title: 'New title', body: 'New body' },
    true,
  )
  expect(result.response.status).toBe(200)
  expect(result.body).toMatchObject({ title: 'New title', body: 'New body' })
  const updateCall = calls.find((call) => call.path === '/api/daemon/pullRequest/update')
  expect(updateCall?.body).toEqual({
    sessionId: 1,
    ref,
    title: 'New title',
    body: 'New body',
  })
})

it('updates a title without sending a description', async () => {
  const result = await rpc('pullRequest/update', { taskId: 1, url, title: 'Only title' }, true)
  expect(result.response.status).toBe(200)
  expect(result.body).toMatchObject({ title: 'Only title', body: 'PR body' })
  const updateCall = calls.find((call) => call.path === '/api/daemon/pullRequest/update')
  expect(updateCall?.body).toEqual({ sessionId: 1, ref, title: 'Only title' })
})

it('rejects an empty pullRequest/update before contacting the daemon', async () => {
  const result = await rpc('pullRequest/update', { taskId: 1, url }, true)
  expect(result.response.status).toBe(400)
  expect(calls).toEqual([])
})

it('enriches explicit Markdown PR links in comment and Task Event reads from the latest snapshot', async () => {
  await rpc('pullRequest/view', { taskId: 1, url })
  await rpc('comment/create', {
    taskId: 1,
    content:
      '[the PR](https://github.com/acme/repo/pull/42?tab=checks) and https://github.com/acme/repo/pull/42',
  })
  const comments = await rpc('task/getEvents', { taskId: 1 })
  expect(comments.body.items).toMatchObject([
    {
      pullRequestLinks: [
        {
          href: 'https://github.com/acme/repo/pull/42?tab=checks',
          canonicalUrl: 'https://github.com/acme/repo/pull/42',
          state: 'open',
        },
      ],
    },
  ])
  const events = await rpc('task/getEvents', { taskId: 1 })
  expect(events.body.items).toMatchObject([
    {
      pullRequestLinks: [
        {
          canonicalUrl: 'https://github.com/acme/repo/pull/42',
          state: 'open',
        },
      ],
    },
  ])
})

it('delivers description PR links on the task_created event only', async () => {
  await rpc('pullRequest/view', { taskId: 1, url })
  await target.client.query(
    `INSERT INTO "tasks" ("id","repoId","title","description","status","agentIds","createdAt","updatedAt") VALUES (2,1,'T2',$1,'open','[]'::jsonb,1,1)`,
    ['[the PR](https://github.com/acme/repo/pull/42?tab=checks)'],
  )
  // 任务创建事件在库里没有正文：读取时由任务行描述投影，再抽取变更链接。
  await target.client.query(
    `INSERT INTO "taskEvents" ("taskId","type","authorId","authorType","createdAt")
     VALUES (2,'task_created',(SELECT "id" FROM "users" LIMIT 1),'user',1)`,
  )
  const events = await rpc('task/getEvents', { taskId: 2 })
  expect(events.body.items).toMatchObject([
    {
      type: 'task_created',
      content: '[the PR](https://github.com/acme/repo/pull/42?tab=checks)',
      pullRequestLinks: [
        {
          href: 'https://github.com/acme/repo/pull/42?tab=checks',
          canonicalUrl: 'https://github.com/acme/repo/pull/42',
          state: 'open',
        },
      ],
    },
  ])
  // 任务级字段已移除：描述里的链接只随事件交付。
  expect((await rpc('task/get', { id: 2 })).body).not.toHaveProperty('pullRequestLinks')
})

it('resolves Markdown attachment PR links without contacting a Computer', async () => {
  await rpc('pullRequest/view', { taskId: 1, url })
  calls.length = 0

  const resolved = await rpc('pullRequest/resolveLinks', {
    content:
      '[the PR](https://github.com/acme/repo/pull/42?tab=checks) and https://github.com/acme/repo/pull/42',
  })

  expect(resolved.response.status).toBe(200)
  expect(resolved.body.items).toEqual([
    {
      href: 'https://github.com/acme/repo/pull/42?tab=checks',
      canonicalUrl: 'https://github.com/acme/repo/pull/42',
      platform: 'github',
      host: 'github.com',
      repositoryPath: 'acme/repo',
      number: 42,
      state: 'open',
      lastRefreshedAt: expect.any(Number),
    },
  ])
  expect(calls).toHaveLength(0)
})

it('lists repository pull requests for the caller Agent without writing DB state', async () => {
  listResult = {
    items: [
      {
        number: 42,
        canonicalUrl: 'https://github.com/acme/repo/pull/42?tab=checks',
        title: 'PR title',
        state: 'open',
        isDraft: false,
        author: 'dev',
        headLabel: 'feature/head',
        baseLabel: 'main',
        updatedAt: 10,
      },
    ],
    hasMore: true,
  }
  const result = await rpc('pullRequest/list', { state: 'open', limit: 30 }, true)

  expect(result.response.status).toBe(200)
  expect(result.body).toEqual({
    items: [
      {
        number: 42,
        canonicalUrl: 'https://github.com/acme/repo/pull/42',
        title: 'PR title',
        state: 'open',
        isDraft: false,
        author: 'dev',
        headLabel: 'feature/head',
        baseLabel: 'main',
        updatedAt: 10,
      },
    ],
    hasMore: true,
    executionComputer: {
      computerId: 1,
      name: 'C',
      mode: 'session',
      source: 'caller_session',
    },
  })
  expect(calls).toEqual([
    {
      path: '/api/daemon/pullRequest/list',
      body: {
        sessionId: 1,
        host: 'github.com',
        repositoryPath: 'acme/repo',
        state: 'open',
        limit: 30,
      },
    },
  ])
  expect(await target.one('SELECT count(*)::int AS n FROM "pullRequests"')).toEqual({ n: 0 })
})

it('sends every list filter and applies --repo on the task repository host', async () => {
  const result = await rpc(
    'pullRequest/list',
    {
      repo: 'acme/other',
      state: 'all',
      author: 'dev',
      base: 'main',
      labels: ['bug', 'p1'],
      createdAfter: '2026-09-01',
      createdBefore: '2026-09-30',
      updatedAfter: '2026-09-02',
      updatedBefore: '2026-09-29',
      limit: 5,
    },
    true,
  )
  expect(result.response.status).toBe(200)
  expect(calls).toEqual([
    {
      path: '/api/daemon/pullRequest/list',
      body: {
        sessionId: 1,
        host: 'github.com',
        repositoryPath: 'acme/other',
        state: 'all',
        author: 'dev',
        base: 'main',
        labels: ['bug', 'p1'],
        createdAfter: '2026-09-01',
        createdBefore: '2026-09-30',
        updatedAfter: '2026-09-02',
        updatedBefore: '2026-09-29',
        limit: 5,
      },
    },
  ])
})

it('rejects Human pullRequest/list because list is Session-scoped', async () => {
  const result = await rpc('pullRequest/list', { state: 'open', limit: 30 })
  expect(result.response.status).toBe(401)
  expect(result.body.code).toBe('AuthenticationRequired')
  expect(calls).toEqual([])
})

it('rejects a repository without a git URL before contacting a Computer', async () => {
  await target.client.query('UPDATE "repos" SET "gitUrl"=NULL WHERE "id"=1')
  const result = await rpc('pullRequest/list', { state: 'open', limit: 30 }, true)
  expect(result.response.status).toBe(400)
  expect(result.body.code).toBe('InvalidParams')
  expect(calls).toEqual([])
})

it('passes through PullRequestFilterUnsupported with the execution computer', async () => {
  daemonFailure = {
    path: '/api/daemon/pullRequest/list',
    status: 400,
    code: 'PullRequestFilterUnsupported',
    message: 'Gitea 不支持以下过滤：state=merged',
    data: { platform: 'gitea', filters: ['state=merged'] },
  }
  const result = await rpc('pullRequest/list', { state: 'merged', limit: 30 }, true)
  expect(result.response.status).toBe(400)
  expect(result.body).toEqual({
    code: 'PullRequestFilterUnsupported',
    message: 'Gitea 不支持以下过滤：state=merged',
    data: {
      platform: 'gitea',
      filters: ['state=merged'],
      executionComputer: {
        computerId: 1,
        name: 'C',
        mode: 'session',
        source: 'caller_session',
      },
    },
  })
})

it('fails loud when the Daemon returns an unparseable pull request URL', async () => {
  listResult = {
    items: [
      {
        number: 42,
        canonicalUrl: 'https://example.test/not/a/pull/42',
        title: 'PR title',
        state: 'open',
        isDraft: false,
        author: null,
        headLabel: 'feature',
        baseLabel: 'main',
        updatedAt: 10,
      },
    ],
    hasMore: false,
  }
  const result = await rpc('pullRequest/list', { state: 'open', limit: 30 }, true)
  expect(result.response.status).toBe(502)
  expect(result.body).toMatchObject({ code: 'InvalidDaemonResponse' })
})

it('rejects malformed pullRequest/list requests', async () => {
  for (const params of [
    { state: 'wat', limit: 30 },
    { state: 'open', limit: 0 },
    { state: 'open', limit: 101 },
    { state: 'open', limit: 30, repo: 'not-a-path' },
  ]) {
    const result = await rpc('pullRequest/list', params, true)
    expect(result.response.status, JSON.stringify(params)).toBe(400)
    expect(result.body.code).toBe('InvalidParams')
  }
  expect(calls).toEqual([])
})
