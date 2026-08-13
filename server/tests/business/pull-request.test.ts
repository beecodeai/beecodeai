import { mkdtempSync, rmSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { buildApp } from '../../src/app-builder.js'
import { openDatabase, type ServerDatabase } from '../../src/db/database.js'
import { createServerDependencies } from '../../src/dependencies.js'
import { toNodeHandler } from '../../src/http-bridge.js'
import { createRouter } from '../../src/router-setup.js'

let root: string, base: string, daemonBase: string
let db: ServerDatabase, api: Server, daemon: Server
const calls: Array<{ path: string; body: unknown }> = []
let baseLabel = 'feature/base'
let merged = false
const snapshot = () => ({
  title: 'PR title',
  state: merged ? 'merged' : 'open',
  author: 'dev',
  is_draft: false,
  head: { label: 'feature/head', sha: 'abc' },
  base: { label: baseLabel },
  updated_at: 10,
  mergeable: !merged,
  merge_state: merged ? 'terminal' : 'mergeable',
  merge_conditions: [],
})
beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), 'pull-request-'))
  calls.length = 0
  merged = false
  baseLabel = 'feature/base'
  daemon = createServer(async (req, res) => {
    const chunks: Buffer[] = []
    for await (const c of req) chunks.push(Buffer.from(c))
    const body = JSON.parse(Buffer.concat(chunks).toString() || '{}')
    calls.push({ path: req.url ?? '', body })
    let result: unknown
    if (req.url === '/api/daemon/pull-request/view') result = snapshot()
    else if (req.url === '/api/daemon/pull-request/merge') {
      merged = true
      result = {
        outcome: 'merged',
        cli_succeeded: true,
        cli_failure_reason: null,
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
    INSERT INTO computers(id,display_name,daemon_endpoint,created_at,updated_at) VALUES('c','C','${daemonBase}',1,1);
    INSERT INTO agents(id,computer_id,runtime_type,created_at,updated_at) VALUES('a','c','claude',1,1);
    INSERT INTO repos(id,repo_type,git_url,created_at,updated_at) VALUES('r','git','https://github.com/acme/repo.git',1,1),('other','git','https://github.com/acme/other.git',1,1);
    INSERT INTO tasks(id,num,repo_id,title,status,agent_ids,executor_agent_id,created_at,updated_at) VALUES('t',1,'r','T','open','["a"]','a',1,1);
    INSERT INTO sessions(id,task_id,agent_id,computer_id,desired_state,created_at,updated_at) VALUES('s','t','a','c','active',1,1);
  `)
  const app = buildApp({
    deps: createServerDependencies(db, { publicUrl: 'https://center.test' }),
    router: createRouter(),
    version: 'test',
  })
  api = createServer(toNodeHandler(app))
  await new Promise<void>((r) => api.listen(0, '127.0.0.1', r))
  const ad = api.address()
  if (!ad || typeof ad === 'string') throw new Error()
  base = `http://127.0.0.1:${ad.port}`
})
afterEach(async () => {
  await new Promise<void>((r) => api.close(() => r()))
  await new Promise<void>((r) => daemon.close(() => r()))
  db.close()
  rmSync(root, { recursive: true, force: true })
})
function context() {
  return Buffer.from(
    JSON.stringify({
      server_url: base,
      daemon_url: daemonBase,
      session_id: 's',
      agent_id: 'a',
      task_id: 't',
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
  const result = await rpc('pull-request/view', { task_id: 't', url })
  expect(result.response.status).toBe(200)
  expect(calls).toEqual([
    {
      path: '/api/daemon/pull-request/view',
      body: { session_id: 's', url: 'https://github.com/acme/repo/pull/42' },
    },
  ])
  expect(
    db.sqlite.prepare('SELECT canonical_url,repository_path,state FROM pull_requests').get(),
  ).toEqual({
    canonical_url: 'https://github.com/acme/repo/pull/42',
    repository_path: 'acme/repo',
    state: 'open',
  })
  expect(db.sqlite.prepare('SELECT COUNT(*) AS n FROM task_events').get()).toEqual({ n: 0 })
})

it('rejects unsupported or unrelated URLs and missing unique executor session before daemon call', async () => {
  expect(
    (await rpc('pull-request/view', { task_id: 't', url: 'https://example.com/x/1' })).body.code,
  ).toBe('InvalidParams')
  expect(
    (await rpc('pull-request/view', { task_id: 't', url: 'https://github.com/acme/other/pull/1' }))
      .body.code,
  ).toBe('PermissionDenied')
  db.sqlite
    .prepare(
      "UPDATE sessions SET desired_state='ended',desired_reason='close',desired_ended_at=2 WHERE id='s'",
    )
    .run()
  expect((await rpc('pull-request/view', { task_id: 't', url })).body.code).toBe('SessionNotFound')
  expect(calls).toHaveLength(0)
})

it('enforces agent role and main-branch privilege before merge execution', async () => {
  db.sqlite.prepare("UPDATE tasks SET executor_agent_id=NULL WHERE id='t'").run()
  expect((await rpc('pull-request/merge', { task_id: 't', url }, true)).body.code).toBe(
    'PermissionDenied',
  )
  expect(calls).toHaveLength(0)
  db.sqlite.prepare("UPDATE tasks SET executor_agent_id='a' WHERE id='t'").run()
  baseLabel = 'main'
  expect((await rpc('pull-request/merge', { task_id: 't', url }, true)).body.code).toBe(
    'PermissionDenied',
  )
  expect(calls.map((c) => c.path)).toEqual(['/api/daemon/pull-request/view'])
  db.sqlite.prepare("UPDATE tasks SET privileged_mode=1 WHERE id='t'").run()
  const mergedResult = await rpc('pull-request/merge', { task_id: 't', url }, true)
  expect(mergedResult.response.status).toBe(200)
  expect(
    calls
      .map((c) => c.path)
      .filter((path) => path.startsWith('/api/daemon/pull-request/'))
      .slice(-3),
  ).toEqual([
    '/api/daemon/pull-request/view',
    '/api/daemon/pull-request/merge',
    '/api/daemon/pull-request/view',
  ])
})

it('writes exactly one system success comment only after post-view confirms merged', async () => {
  const first = await rpc('pull-request/merge', { task_id: 't', url })
  expect(first.response.status).toBe(200)
  const events = db.sqlite
    .prepare("SELECT author_type,type,payload FROM task_events WHERE type='comment'")
    .all() as Array<Record<string, unknown>>
  expect(events).toHaveLength(1)
  expect(events[0]?.author_type).toBe('system')
  expect(String(events[0]?.payload)).toContain('https://github.com/acme/repo/pull/42')
  await rpc('pull-request/merge', { task_id: 't', url })
  expect(
    db.sqlite.prepare("SELECT COUNT(*) AS n FROM task_events WHERE type='comment'").get(),
  ).toEqual({ n: 1 })
})

it('enriches explicit Markdown PR links in comment and Task Event reads from the latest snapshot', async () => {
  await rpc('pull-request/view', { task_id: 't', url })
  await rpc('comment/create', {
    task_id: 't',
    content:
      '[the PR](https://github.com/acme/repo/pull/42?tab=checks) and https://github.com/acme/repo/pull/42',
  })
  const comments = await rpc('comment/list', { task_id: 't' })
  expect(comments.body.comments).toMatchObject([
    {
      pull_request_links: [
        {
          href: 'https://github.com/acme/repo/pull/42?tab=checks',
          canonical_url: 'https://github.com/acme/repo/pull/42',
          state: 'open',
        },
      ],
    },
  ])
  const events = await rpc('task/getEvents', { task_id: 't' })
  expect(events.body.events).toMatchObject([
    {
      pull_request_links: [
        {
          canonical_url: 'https://github.com/acme/repo/pull/42',
          state: 'open',
        },
      ],
    },
  ])
})
