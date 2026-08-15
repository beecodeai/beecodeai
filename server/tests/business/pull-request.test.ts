import { mkdtempSync, rmSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { buildApp } from '../../src/app-builder.js'
import { openDatabase, type ServerDatabase } from '../../src/db/database.js'
import { createServerDependencies, type ServerDependencies } from '../../src/dependencies.js'
import { toNodeHandler } from '../../src/http-bridge.js'
import { createRouter } from '../../src/router-setup.js'

let root: string, base: string, daemonBase: string
let db: ServerDatabase, api: Server, daemon: Server, deps: ServerDependencies
const calls: Array<{ path: string; body: unknown }> = []
let baseLabel = 'feature/base'
let mergeDelayMs = 0
let merged = false
const snapshot = () => ({
  title: 'PR title',
  state: merged ? 'merged' : 'open',
  author: 'dev',
  isDraft: false,
  head: { label: 'feature/head', sha: 'abc' },
  base: { label: baseLabel },
  updatedAt: 10,
  mergeable: !merged,
  mergeState: merged ? 'terminal' : 'mergeable',
  mergeConditions: [],
})
beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), 'pull-request-'))
  calls.length = 0
  merged = false
  mergeDelayMs = 0
  baseLabel = 'feature/base'
  daemon = createServer(async (req, res) => {
    const chunks: Buffer[] = []
    for await (const c of req) chunks.push(Buffer.from(c))
    const body = JSON.parse(Buffer.concat(chunks).toString() || '{}')
    calls.push({ path: req.url ?? '', body })
    let result: unknown
    if (req.url === '/api/daemon/pullRequest/view') result = snapshot()
    else if (req.url === '/api/daemon/pullRequest/merge') {
      if (mergeDelayMs > 0) await new Promise((resolve) => setTimeout(resolve, mergeDelayMs))
      merged = true
      result = {
        outcome: 'merged',
        cliSucceeded: true,
        cliFailureReason: null,
        diagnostic: null,
        snapshot: snapshot(),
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
  db = openDatabase(join(root, 'server.db'))
  db.sqlite.exec(`
    INSERT INTO computers(id,displayName,daemonEndpoint,createdAt,updatedAt) VALUES('c','C','${daemonBase}',1,1);
    INSERT INTO agents(id,computerId,runtimeType,createdAt,updatedAt) VALUES('a','c','claude',1,1);
    INSERT INTO repos(id,repoType,gitUrl,createdAt,updatedAt) VALUES('r','git','https://github.com/acme/repo.git',1,1),('other','git','https://github.com/acme/other.git',1,1);
    INSERT INTO tasks(id,num,repoId,title,status,agentIds,executorAgentId,createdAt,updatedAt) VALUES('t',1,'r','T','open','["a"]','a',1,1);
    INSERT INTO sessions(id,taskId,agentId,computerId,desiredState,createdAt,updatedAt) VALUES('s','t','a','c','active',1,1);
  `)
  deps = createServerDependencies(db, { publicUrl: 'https://center.test', daemonTimeoutMs: 50 })
  const app = buildApp({
    deps,
    router: createRouter(),
    version: 'test',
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
  db.close()
  rmSync(root, { recursive: true, force: true })
})
function context() {
  return Buffer.from(
    JSON.stringify({
      serverUrl: base,
      daemonUrl: daemonBase,
      sessionId: 's',
      agentId: 'a',
      taskId: 't',
    }),
  ).toString('base64url')
}
async function rpc(method: string, params: unknown, asAgent = false) {
  const response = await fetch(`${base}/api/${method}`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      ...(asAgent ? { 'x-beecodeai-session-context': context() } : {}),
    },
    body: JSON.stringify(params),
  })
  return { response, body: (await response.json()) as Record<string, unknown> }
}
const url = 'https://github.com/acme/repo/pull/42?x=1#fragment'

it('validates Task/Repo/session relationships, calls exact execution endpoint and stores only snapshot', async () => {
  const result = await rpc('pullRequest/view', { taskId: 't', url })
  expect(result.response.status).toBe(200)
  expect(calls).toEqual([
    {
      path: '/api/daemon/pullRequest/view',
      body: { sessionId: 's', url: 'https://github.com/acme/repo/pull/42' },
    },
  ])
  expect(
    db.sqlite.prepare('SELECT canonicalUrl,repositoryPath,state FROM pullRequests').get(),
  ).toEqual({
    canonicalUrl: 'https://github.com/acme/repo/pull/42',
    repositoryPath: 'acme/repo',
    state: 'open',
  })
  expect(db.sqlite.prepare('SELECT COUNT(*) AS n FROM taskEvents').get()).toEqual({ n: 0 })
})

it('rejects unsupported URLs, allows unrelated repositories and requires a unique executor session', async () => {
  expect(
    (await rpc('pullRequest/view', { taskId: 't', url: 'https://example.com/x/1' })).body.code,
  ).toBe('InvalidParams')
  expect(
    (
      await rpc('pullRequest/view', {
        taskId: 't',
        url: 'https://github.com/acme/other/pull/1',
      })
    ).response.status,
  ).toBe(200)
  db.sqlite
    .prepare(
      "UPDATE sessions SET desiredState='ended',desiredReason='close',desiredEndedAt=2 WHERE id='s'",
    )
    .run()
  expect((await rpc('pullRequest/view', { taskId: 't', url })).body.code).toBe('SessionNotFound')
  expect(calls).toHaveLength(1)
})

it('rejects an ended agent context before any PR daemon request', async () => {
  db.sqlite
    .prepare(
      "UPDATE sessions SET desiredState='ended',desiredReason='agent_paused',desiredEndedAt=2 WHERE id='s'",
    )
    .run()
  const result = await rpc('pullRequest/merge', { taskId: 't', url }, true)
  expect(result.response.status).toBe(404)
  expect(result.body.code).toBe('SessionNotFound')
  expect(calls).toEqual([])
})

it('enforces agent role and main-branch privilege before merge execution', async () => {
  db.sqlite.exec(`
    INSERT INTO agents(id,computerId,runtimeType,createdAt,updatedAt) VALUES('b','c','claude',1,1);
    INSERT INTO sessions(id,taskId,agentId,computerId,desiredState,createdAt,updatedAt) VALUES('sb','t','b','c','active',1,1);
    UPDATE tasks SET executorAgentId='b' WHERE id='t';
  `)
  expect((await rpc('pullRequest/merge', { taskId: 't', url }, true)).body.code).toBe(
    'PermissionDenied',
  )
  expect(calls.map((c) => c.path)).toEqual(['/api/daemon/pullRequest/view'])
  calls.length = 0
  db.sqlite.prepare("UPDATE tasks SET executorAgentId='a' WHERE id='t'").run()
  baseLabel = 'main'
  expect((await rpc('pullRequest/merge', { taskId: 't', url }, true)).body.code).toBe(
    'PermissionDenied',
  )
  expect(calls.map((c) => c.path)).toEqual(['/api/daemon/pullRequest/view'])
  db.sqlite.prepare("UPDATE tasks SET privilegedMode=1 WHERE id='t'").run()
  const mergedResult = await rpc('pullRequest/merge', { taskId: 't', url }, true)
  expect(mergedResult.response.status).toBe(200)
  expect(
    calls
      .map((c) => c.path)
      .filter((path) => path.startsWith('/api/daemon/pullRequest/'))
      .slice(-3),
  ).toEqual([
    '/api/daemon/pullRequest/view',
    '/api/daemon/pullRequest/merge',
    '/api/daemon/pullRequest/view',
  ])
})

it('allows a real merge to exceed the short read deadline', async () => {
  mergeDelayMs = 100
  const result = await rpc('pullRequest/merge', { taskId: 't', url })
  expect(result.response.status).toBe(200)
  expect(result.body.outcome).toBe('merged')
})

it('writes exactly one system success comment only after post-view confirms merged', async () => {
  const first = await rpc('pullRequest/merge', { taskId: 't', url })
  expect(first.response.status).toBe(200)
  const events = db.sqlite
    .prepare("SELECT authorType,type,content FROM taskEvents WHERE type='pull_request_merged'")
    .all() as Array<Record<string, unknown>>
  expect(events).toHaveLength(1)
  expect(events[0]?.authorType).toBe('system')
  expect(String(events[0]?.content)).toContain('https://github.com/acme/repo/pull/42')
  await rpc('pullRequest/merge', { taskId: 't', url })
  expect(
    db.sqlite
      .prepare("SELECT COUNT(*) AS n FROM taskEvents WHERE type='pull_request_merged'")
      .get(),
  ).toEqual({ n: 1 })
})

it('enriches explicit Markdown PR links in comment and Task Event reads from the latest snapshot', async () => {
  await rpc('pullRequest/view', { taskId: 't', url })
  await rpc('comment/create', {
    taskId: 't',
    content:
      '[the PR](https://github.com/acme/repo/pull/42?tab=checks) and https://github.com/acme/repo/pull/42',
  })
  const comments = await rpc('comment/list', { taskId: 't' })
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
  const events = await rpc('task/getEvents', { taskId: 't' })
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
