import { mkdtempSync, rmSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it } from 'vitest'
import type { ServerDependencies } from '../../src/dependencies.js'
import { BeeCodeAIServer } from '../../src/server.js'
import { type OpenTestDatabase, openTestDatabase } from '../fixtures/postgres.js'

type Call = { daemon: string; path: string; body: Record<string, unknown> }
const servers: Server[] = []
const centers: BeeCodeAIServer[] = []
let root = ''
let target: OpenTestDatabase | undefined
afterEach(async () => {
  for (const center of centers.splice(0)) await center.stop()
  for (const server of servers.splice(0)) await new Promise<void>((r) => server.close(() => r()))
  await target?.cleanup()
  target = undefined
  if (root) rmSync(root, { recursive: true, force: true })
})
async function fakeDaemon(name: string, calls: Call[], shouldFail: () => boolean) {
  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = []
    for await (const chunk of req) chunks.push(Buffer.from(chunk))
    const body = JSON.parse(Buffer.concat(chunks).toString() || '{}') as Record<string, unknown>
    calls.push({ daemon: name, path: req.url ?? '', body })
    res.setHeader('content-type', 'application/json')
    if (shouldFail() && req.url?.endsWith('/task/cleanup')) {
      res.statusCode = 503
      res.end(JSON.stringify({ code: 'ComputerOffline', message: 'offline' }))
      return
    }
    if (req.url?.endsWith('/computer/health'))
      res.end(JSON.stringify({ ok: true, computerId: body.computerId }))
    else if (req.url?.endsWith('/session/status')) res.end(JSON.stringify({ sessions: [] }))
    else if (req.url?.endsWith('/session/ensure'))
      res.end(JSON.stringify({ status: 'already_exists', lastStatus: 'idle' }))
    else if (req.url?.endsWith('/session/eventsAvailable'))
      res.end(JSON.stringify({ status: 'accepted' }))
    else if (req.url?.endsWith('/runtime/models'))
      res.end(
        JSON.stringify({
          supported: true,
          loggedIn: true,
          account: null,
          items: [{ value: name, displayName: name, description: name }],
          emptyMessage: '',
        }),
      )
    else if (req.url?.endsWith('/session/interrupt')) res.end(JSON.stringify({ interrupted: true }))
    else if (req.url?.endsWith('/pullRequest/view'))
      res.end(
        JSON.stringify({
          title: 'PR',
          state: 'open',
          author: name,
          isDraft: false,
          head: { label: 'feature', sha: 'abc' },
          base: { label: 'feature/base' },
          updatedAt: 1,
          mergeable: true,
          mergeState: 'mergeable',
          mergeConditions: [],
        }),
      )
    else if (req.url?.endsWith('/task/cleanup')) res.end(JSON.stringify({ status: 'cleaned' }))
    else res.end(JSON.stringify({ status: 'accepted' }))
  })
  servers.push(server)
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('MissingDaemonAddress')
  return `http://127.0.0.1:${address.port}`
}
function deps(server: BeeCodeAIServer) {
  const value = (server as unknown as { dependencies: ServerDependencies | null }).dependencies
  if (!value) throw new Error('MissingDependencies')
  return value
}
async function rpc(base: string, method: string, body: Record<string, unknown>) {
  const response = await fetch(`${base}/api/${method}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  })
  return { status: response.status, body: (await response.json()) as Record<string, unknown> }
}
it('routes two Computers independently, survives restart, and cleans Daemon Task data without deleting central records', async () => {
  root = mkdtempSync(join(tmpdir(), 'server-two-computers-'))
  const calls: Call[] = []
  let failB = true
  const endpointA = await fakeDaemon('a', calls, () => false)
  const endpointB = await fakeDaemon('b', calls, () => failB)
  target = await openTestDatabase('multi_computer')
  await target.client.query(
    `INSERT INTO "computers" ("id","name","daemonEndpoint","createdAt","updatedAt") VALUES (1,'A',$1,1,1),(2,'B',$2,1,1)`,
    [endpointA, endpointB],
  )
  await target.client.query(`
    INSERT INTO "agents" ("id","name","computerId","runtimeType","createdAt","updatedAt") VALUES (1,'Agent 1',1,'claude',1,1),(2,'Agent 2',2,'claude',1,1);
    INSERT INTO "repos" ("id","name","repoType","gitUrl","createdAt","updatedAt") VALUES (1,'Repo 1','git','https://github.com/acme/repo.git',1,1);
    INSERT INTO "tasks" ("id","repoId","title","status","agentIds","executorAgentId","createdAt","updatedAt") VALUES (1,1,'Live','open','[1,2]'::jsonb,1,1,1);
    INSERT INTO "sessions" ("id","taskId","agentId","computerId","desiredState","lastStatus","lastStatusAt","createdAt","updatedAt") VALUES (1,1,1,1,'active','idle',1,1,1),(2,1,2,2,'active','idle',1,1,1);
    INSERT INTO "tasks" ("id","repoId","title","status","closedAt","agentIds","createdAt","updatedAt") VALUES (2,1,'Old','closed',1,'[1,2]'::jsonb,1,1);
    INSERT INTO "sessions" ("id","taskId","agentId","computerId","desiredState","desiredReason","desiredEndedAt","createdAt","updatedAt") VALUES (3,2,1,1,'ended','close',1,1,1),(4,2,2,2,'ended','close',1,1,1);
  `)
  await target.syncIdentities()
  const center = new BeeCodeAIServer({
    databaseUrl: target.appUrl,
    host: '127.0.0.1',
    port: 0,
    schedulerIntervalMs: 60_000,
    cleanerIntervalMs: 60_000,
    taskTtlMs: 1,
  })
  centers.push(center)
  const address = await center.start()
  const base = `http://127.0.0.1:${address.port}`
  calls.length = 0
  expect(
    (await rpc(base, 'runtime/listModels', { computerId: 2, runtimeType: 'claude' })).body.items,
  ).toMatchObject([{ value: 'b' }])
  expect((await rpc(base, 'session/interrupt', { sessionId: 1 })).status).toBe(200)
  await rpc(base, 'pullRequest/view', {
    taskId: 1,
    url: 'https://github.com/acme/repo/pull/1',
  })
  const productCalls = calls.filter((call) =>
    [
      '/api/daemon/runtime/models',
      '/api/daemon/session/interrupt',
      '/api/daemon/pullRequest/view',
    ].includes(call.path),
  )
  expect(productCalls.map((call) => [call.daemon, call.path])).toEqual([
    ['b', '/api/daemon/runtime/models'],
    ['a', '/api/daemon/session/interrupt'],
    ['a', '/api/daemon/pullRequest/view'],
  ])
  await deps(center).cleaner.tick()
  expect(await target.one('SELECT count(*)::int AS n FROM "tasks" WHERE "id"=2')).toEqual({ n: 1 })
  failB = false
  await deps(center).cleaner.tick()
  expect(await target.one('SELECT count(*)::int AS n FROM "tasks" WHERE "id"=2')).toEqual({ n: 1 })
  expect(
    calls.filter((call) => call.path === '/api/daemon/task/cleanup').map((call) => call.body),
  ).toContainEqual({ taskId: 2 })
  await center.stop()
  centers.splice(centers.indexOf(center), 1)
  const restarted = new BeeCodeAIServer({ databaseUrl: target.appUrl, host: '127.0.0.1', port: 0 })
  centers.push(restarted)
  const next = await restarted.start()
  calls.length = 0
  expect(
    (
      await rpc(`http://127.0.0.1:${next.port}`, 'runtime/listModels', {
        computerId: 1,
        runtimeType: 'claude',
      })
    ).body.items,
  ).toMatchObject([{ value: 'a' }])
  expect(calls.some((call) => call.daemon === 'a' && call.path.endsWith('/runtime/models'))).toBe(
    true,
  )
  expect(await target.one('SELECT count(*)::int AS n FROM "pullRequests"')).toEqual({ n: 1 })
})
