import { mkdtempSync, rmSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it } from 'vitest'
import { openDatabase } from '../../src/db/database.js'
import type { ServerDependencies } from '../../src/dependencies.js'
import { BeeCodeAIServer } from '../../src/server.js'

type Call = { daemon: string; path: string; body: Record<string, unknown> }
const servers: Server[] = []
const centers: BeeCodeAIServer[] = []
let root = ''
afterEach(async () => {
  for (const center of centers.splice(0)) await center.stop()
  for (const server of servers.splice(0)) await new Promise<void>((r) => server.close(() => r()))
  if (root) rmSync(root, { recursive: true, force: true })
})
async function fakeDaemon(name: string, calls: Call[], shouldFail: () => boolean) {
  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = []
    for await (const chunk of req) chunks.push(Buffer.from(chunk))
    const body = JSON.parse(Buffer.concat(chunks).toString() || '{}') as Record<string, unknown>
    calls.push({ daemon: name, path: req.url ?? '', body })
    res.setHeader('content-type', 'application/json')
    if (shouldFail() && req.url?.endsWith('/session/cleanup')) {
      res.statusCode = 503
      res.end(JSON.stringify({ code: 'ComputerOffline', message: 'offline' }))
      return
    }
    if (req.url?.endsWith('/computer/health'))
      res.end(JSON.stringify({ ok: true, computer_id: body.computer_id }))
    else if (req.url?.endsWith('/session/status')) res.end(JSON.stringify({ sessions: [] }))
    else if (req.url?.endsWith('/session/ensure'))
      res.end(JSON.stringify({ status: 'already_exists', last_status: 'idle' }))
    else if (req.url?.endsWith('/session/events-available'))
      res.end(JSON.stringify({ status: 'accepted' }))
    else if (req.url?.endsWith('/runtime/models'))
      res.end(
        JSON.stringify({
          supported: true,
          loggedIn: true,
          account: null,
          models: [{ value: name, displayName: name, description: name }],
          emptyMessage: '',
        }),
      )
    else if (req.url?.endsWith('/session/interrupt')) res.end(JSON.stringify({ interrupted: true }))
    else if (req.url?.endsWith('/pull-request/view'))
      res.end(
        JSON.stringify({
          title: 'PR',
          state: 'open',
          author: name,
          is_draft: false,
          head: { label: 'feature', sha: 'abc' },
          base: { label: 'feature/base' },
          updated_at: 1,
          mergeable: true,
          merge_state: 'mergeable',
          merge_conditions: [],
        }),
      )
    else if (req.url?.endsWith('/session/cleanup')) res.end(JSON.stringify({ status: 'cleaned' }))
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
it('routes two Computers independently, survives restart, and cleans only after every Daemon confirms', async () => {
  root = mkdtempSync(join(tmpdir(), 'server-two-computers-'))
  const path = join(root, 'server.db')
  const calls: Call[] = []
  let failB = true
  const endpointA = await fakeDaemon('a', calls, () => false)
  const endpointB = await fakeDaemon('b', calls, () => failB)
  const seeded = openDatabase(path)
  seeded.sqlite.exec(`
    INSERT INTO computers(id,display_name,daemon_endpoint,created_at,updated_at) VALUES('ca','A','${endpointA}',1,1),('cb','B','${endpointB}',1,1);
    INSERT INTO agents(id,computer_id,runtime_type,created_at,updated_at) VALUES('a','ca','claude',1,1),('b','cb','claude',1,1);
    INSERT INTO repos(id,repo_type,git_url,created_at,updated_at) VALUES('r','git','https://github.com/acme/repo.git',1,1);
    INSERT INTO tasks(id,num,repo_id,title,status,agent_ids,executor_agent_id,created_at,updated_at) VALUES('live',1,'r','Live','open','["a","b"]','a',1,1);
    INSERT INTO sessions(id,task_id,agent_id,computer_id,desired_state,last_status,last_status_at,created_at,updated_at) VALUES('sa','live','a','ca','active','idle',1,1,1),('sb','live','b','cb','active','idle',1,1,1);
    INSERT INTO tasks(id,num,repo_id,title,status,closed_at,agent_ids,created_at,updated_at) VALUES('old',2,'r','Old','closed',1,'["a","b"]',1,1);
    INSERT INTO sessions(id,task_id,agent_id,computer_id,desired_state,desired_reason,desired_ended_at,created_at,updated_at) VALUES('old-a','old','a','ca','ended','close',1,1,1),('old-b','old','b','cb','ended','close',1,1,1);
  `)
  seeded.close()
  const center = new BeeCodeAIServer({
    databasePath: path,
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
  expect((await rpc(base, 'runtime/models', { computer_id: 'cb' })).body.models).toMatchObject([
    { value: 'b' },
  ])
  expect((await rpc(base, 'session/interrupt', { session_id: 'sa' })).status).toBe(200)
  await rpc(base, 'pull-request/view', {
    task_id: 'live',
    url: 'https://github.com/acme/repo/pull/1',
  })
  const productCalls = calls.filter((call) =>
    [
      '/api/daemon/runtime/models',
      '/api/daemon/session/interrupt',
      '/api/daemon/pull-request/view',
    ].includes(call.path),
  )
  expect(productCalls.map((call) => [call.daemon, call.path])).toEqual([
    ['b', '/api/daemon/runtime/models'],
    ['a', '/api/daemon/session/interrupt'],
    ['a', '/api/daemon/pull-request/view'],
  ])
  await deps(center).cleaner.tick()
  expect(
    deps(center).db.sqlite.prepare("SELECT COUNT(*) AS n FROM tasks WHERE id='old'").get(),
  ).toEqual({ n: 1 })
  failB = false
  await deps(center).cleaner.tick()
  expect(
    deps(center).db.sqlite.prepare("SELECT COUNT(*) AS n FROM tasks WHERE id='old'").get(),
  ).toEqual({ n: 0 })
  await center.stop()
  centers.splice(centers.indexOf(center), 1)
  const restarted = new BeeCodeAIServer({ databasePath: path, host: '127.0.0.1', port: 0 })
  centers.push(restarted)
  const next = await restarted.start()
  calls.length = 0
  expect(
    (await rpc(`http://127.0.0.1:${next.port}`, 'runtime/models', { computer_id: 'ca' })).body
      .models,
  ).toMatchObject([{ value: 'a' }])
  expect(calls.some((call) => call.daemon === 'a' && call.path.endsWith('/runtime/models'))).toBe(
    true,
  )
  expect(
    deps(restarted).db.sqlite.prepare('SELECT COUNT(*) AS n FROM pull_requests').get(),
  ).toEqual({ n: 1 })
})
