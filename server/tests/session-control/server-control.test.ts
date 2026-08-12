import { mkdtempSync, rmSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { buildApp } from '../../src/app-builder.js'
import { openDatabase, type ServerDatabase } from '../../src/db/database.js'
import { createServerDependencies, type ServerDependencies } from '../../src/dependencies.js'
import { toNodeHandler } from '../../src/http-bridge.js'
import { createRouter } from '../../src/router-setup.js'

let root: string, db: ServerDatabase, server: Server, base: string, deps: ServerDependencies
const daemons: Server[] = []
beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), 'control-'))
  db = openDatabase(join(root, 'db'))
  deps = createServerDependencies(db, {
    publicUrl: 'http://center.test',
    attachmentDir: join(root, 'a'),
    daemonTimeoutMs: 100,
    retryBaseMs: 10,
    retryMaxMs: 20,
  })
  const app = buildApp({ deps, router: createRouter(), version: 'test' })
  server = createServer(toNodeHandler(app))
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
  const a = server.address()
  if (!a || typeof a === 'string') throw 0
  base = `http://127.0.0.1:${a.port}`
})
afterEach(async () => {
  await new Promise<void>((r) => server.close(() => r()))
  await Promise.all(daemons.splice(0).map((s) => new Promise<void>((r) => s.close(() => r()))))
  await deps.coordinator.stop()
  db.close()
  rmSync(root, { recursive: true, force: true })
})
async function rpc(method: string, params: unknown = {}, headers: Record<string, string> = {}) {
  const response = await fetch(`${base}/api/${method}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify(params),
  })
  return { response, body: (await response.json()) as Record<string, unknown> }
}
async function daemon(computerId: string, seen: string[]) {
  const s = createServer(async (req, res) => {
    seen.push(req.url ?? '')
    const chunks = []
    for await (const c of req) chunks.push(c)
    const body = JSON.parse(Buffer.concat(chunks).toString())
    res.setHeader('content-type', 'application/json')
    if (req.url?.endsWith('/computer/health'))
      res.end(JSON.stringify({ ok: true, computer_id: computerId }))
    else if (req.url?.endsWith('/session/ensure'))
      res.end(JSON.stringify({ status: 'accepted', last_status: 'preparing' }))
    else if (req.url?.endsWith('/session/events-available'))
      res.end(JSON.stringify({ status: 'accepted' }))
    else if (req.url?.endsWith('/session/stop')) res.end(JSON.stringify({ status: 'stopped' }))
    else res.end(JSON.stringify({ status: 'ok', body }))
  })
  daemons.push(s)
  await new Promise<void>((r) => s.listen(0, '127.0.0.1', r))
  const a = s.address()
  if (!a || typeof a === 'string') throw 0
  return a.port
}

describe('server session control', () => {
  it('registers only after health identity verification and keeps list/get center-only', async () => {
    const c = (await rpc('computer/create', { display_name: 'C' })).body.computer_id as string
    const seen: string[] = []
    const port = await daemon(c, seen)
    expect(
      (await rpc('daemon/computer/register', { computer_id: c, listen_port: port })).response
        .status,
    ).toBe(200)
    expect((await rpc('computer/get', { id: c })).body.daemon_endpoint).toBe(
      `http://127.0.0.1:${port}`,
    )
    const before = seen.length
    await rpc('session/list', {})
    expect(seen).toHaveLength(before)
  })
  it('atomically plans desired sessions and dispatches ensure after commit', async () => {
    const c = (await rpc('computer/create', { display_name: 'C' })).body.computer_id as string
    const seen: string[] = []
    const port = await daemon(c, seen)
    await rpc('daemon/computer/register', { computer_id: c, listen_port: port })
    await rpc('agent/create', { id: 'a1', computer_id: c, runtime_type: 'claude' })
    await rpc('repo/create', { id: 'r1', repo_type: 'git', git_url: 'x' })
    const t = (await rpc('task/create', { repo_id: 'r1', title: 'T' })).body as { id: string }
    await rpc('task/updateAgents', {
      id: t.id,
      changes: [{ action: 'assign_agent', agent_id: 'a1' }],
    })
    await new Promise((r) => setTimeout(r, 20))
    expect((await rpc('session/list', {})).body.sessions).toHaveLength(1)
    expect(seen).toContain('/api/daemon/session/ensure')
  })
  it('rejects a wrong health identity without overwriting the prior endpoint', async () => {
    const c = (await rpc('computer/create', { display_name: 'C' })).body.computer_id as string
    const goodSeen: string[] = []
    const goodPort = await daemon(c, goodSeen)
    await rpc('daemon/computer/register', { computer_id: c, listen_port: goodPort })
    const wrongSeen: string[] = []
    const wrongPort = await daemon('other', wrongSeen)
    const failed = await rpc('daemon/computer/register', { computer_id: c, listen_port: wrongPort })
    expect(failed.response.status).toBe(503)
    expect(failed.body.code).toBe('EndpointUnreachable')
    expect((await rpc('computer/get', { id: c })).body.daemon_endpoint).toBe(
      `http://127.0.0.1:${goodPort}`,
    )
  })
  it('keeps committed desired state when post-commit delivery fails', async () => {
    const c = (await rpc('computer/create', { display_name: 'C' })).body.computer_id as string
    const failing = createServer(async (req, res) => {
      const chunks = []
      for await (const chunk of req) chunks.push(chunk)
      res.setHeader('content-type', 'application/json')
      if (req.url?.endsWith('/computer/health'))
        res.end(JSON.stringify({ ok: true, computer_id: c }))
      else {
        res.statusCode = 503
        res.end(JSON.stringify({ code: 'Busy', message: 'offline' }))
      }
    })
    daemons.push(failing)
    await new Promise<void>((r) => failing.listen(0, '127.0.0.1', r))
    const address = failing.address()
    if (!address || typeof address === 'string') throw 0
    await rpc('daemon/computer/register', { computer_id: c, listen_port: address.port })
    await rpc('agent/create', { id: 'a1', computer_id: c, runtime_type: 'claude' })
    await rpc('repo/create', { id: 'r1', repo_type: 'git', git_url: 'x' })
    const t = (await rpc('task/create', { repo_id: 'r1', title: 'T' })).body as { id: string }
    expect(
      (
        await rpc('task/updateAgents', {
          id: t.id,
          changes: [{ action: 'assign_agent', agent_id: 'a1' }],
        })
      ).response.status,
    ).toBe(200)
    expect((await rpc('session/list', { task_id: t.id })).body.sessions).toMatchObject([
      { desired_state: 'active' },
    ])
  })
  it('closes then reopens with a new session id and does not wait for event delivery', async () => {
    const c = (await rpc('computer/create', { display_name: 'C' })).body.computer_id as string
    const seen: string[] = []
    const port = await daemon(c, seen)
    await rpc('daemon/computer/register', { computer_id: c, listen_port: port })
    await rpc('agent/create', { id: 'a1', computer_id: c, runtime_type: 'claude' })
    await rpc('repo/create', { id: 'r1', repo_type: 'git', git_url: 'x' })
    const t = (await rpc('task/create', { repo_id: 'r1', title: 'T' })).body as { id: string }
    await rpc('task/updateAgents', {
      id: t.id,
      changes: [{ action: 'assign_agent', agent_id: 'a1' }],
    })
    const first = (
      (await rpc('session/list', { task_id: t.id })).body.sessions as Array<{ id: string }>
    )[0]?.id
    await rpc('task/close', { id: t.id })
    await new Promise((r) => setTimeout(r, 10))
    expect(seen).toContain('/api/daemon/session/stop')
    await rpc('task/reopen', { id: t.id })
    const active = (
      (await rpc('session/list', { task_id: t.id, desired_state: 'active' })).body
        .sessions as Array<{ id: string }>
    )[0]?.id
    expect(active).not.toBe(first)
  })
  it('computer delete ends sessions without changing membership and stops after commit', async () => {
    const c = (await rpc('computer/create', { display_name: 'C' })).body.computer_id as string
    const seen: string[] = []
    const port = await daemon(c, seen)
    await rpc('daemon/computer/register', { computer_id: c, listen_port: port })
    await rpc('agent/create', { id: 'a1', computer_id: c, runtime_type: 'claude' })
    await rpc('repo/create', { id: 'r1', repo_type: 'git', git_url: 'x' })
    const t = (await rpc('task/create', { repo_id: 'r1', title: 'T' })).body as { id: string }
    await rpc('task/updateAgents', {
      id: t.id,
      changes: [{ action: 'assign_agent', agent_id: 'a1' }],
    })
    await rpc('computer/delete', { id: c })
    await new Promise((r) => setTimeout(r, 20))
    expect((await rpc('task/get', { id: t.id })).body.agent_ids).toEqual(['a1'])
    expect(seen).toContain('/api/daemon/session/stop')
  })
  it('maps a completely invalid advertise endpoint to InvalidParams without changing the endpoint', async () => {
    const c = (await rpc('computer/create', { display_name: 'C' })).body.computer_id as string
    const seen: string[] = []
    const port = await daemon(c, seen)
    await rpc('daemon/computer/register', { computer_id: c, listen_port: port })
    const failed = await rpc('daemon/computer/register', {
      computer_id: c,
      listen_port: port,
      advertise_endpoint: 'not-a-url',
    })
    expect(failed.response.status).toBe(400)
    expect(failed.body.code).toBe('InvalidParams')
    expect((await rpc('computer/get', { id: c })).body.daemon_endpoint).toBe(
      `http://127.0.0.1:${port}`,
    )
  })

  it('uses the socket peer instead of a forged peer header', async () => {
    const c = (await rpc('computer/create', { display_name: 'C' })).body.computer_id as string
    const seen: string[] = []
    const port = await daemon(c, seen)
    const registered = await rpc(
      'daemon/computer/register',
      { computer_id: c, listen_port: port },
      { 'x-beecodeai-peer-ip': '203.0.113.9' },
    )
    expect(registered.response.status).toBe(200)
    expect(registered.body.daemon_endpoint).toBe(`http://127.0.0.1:${port}`)
  })

  it('does not dispatch when the desired-state transaction rolls back', async () => {
    const c = (await rpc('computer/create', { display_name: 'C' })).body.computer_id as string
    const seen: string[] = []
    const port = await daemon(c, seen)
    await rpc('daemon/computer/register', { computer_id: c, listen_port: port })
    await rpc('agent/create', { id: 'a1', computer_id: c, runtime_type: 'claude' })
    await rpc('repo/create', { id: 'r1', repo_type: 'git', git_url: 'x' })
    const t = (await rpc('task/create', { repo_id: 'r1', title: 'T' })).body as { id: string }
    await new Promise((resolve) => setTimeout(resolve, 10))
    const before = seen.length
    db.sqlite.exec(
      "CREATE TRIGGER reject_session BEFORE INSERT ON sessions BEGIN SELECT RAISE(ABORT,'reject'); END",
    )
    const failed = await rpc('task/updateAgents', {
      id: t.id,
      changes: [{ action: 'assign_agent', agent_id: 'a1' }],
    })
    expect(failed.response.status).toBe(500)
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(seen).toHaveLength(before)
    expect((await rpc('session/list', { task_id: t.id })).body.sessions).toEqual([])
  })

  it('returns register before asynchronous reconcile completes', async () => {
    const c = (await rpc('computer/create', { display_name: 'C' })).body.computer_id as string
    db.sqlite.exec(`
      INSERT INTO repos(id,repo_type,git_url,created_at,updated_at) VALUES('r1','git','x',1,1);
      INSERT INTO agents(id,computer_id,runtime_type,created_at,updated_at) VALUES('a1','${c}','claude',1,1);
      INSERT INTO tasks(id,num,repo_id,title,description,status,agent_ids,created_at,updated_at) VALUES('t1',1,'r1','T','','open','["a1"]',1,1);
      INSERT INTO sessions(id,task_id,agent_id,computer_id,desired_state,created_at,updated_at) VALUES('s1','t1','a1','${c}','active',1,1);
    `)
    let releaseEnsure!: () => void
    const ensureBlocked = new Promise<void>((resolve) => (releaseEnsure = resolve))
    const fake = createServer(async (req, res) => {
      for await (const _chunk of req) {
        /* drain */
      }
      res.setHeader('content-type', 'application/json')
      if (req.url?.endsWith('/computer/health'))
        res.end(JSON.stringify({ ok: true, computer_id: c }))
      else if (req.url?.endsWith('/session/ensure')) {
        await ensureBlocked
        res.end(JSON.stringify({ status: 'accepted', last_status: 'preparing' }))
      } else res.end(JSON.stringify({ status: 'accepted' }))
    })
    daemons.push(fake)
    await new Promise<void>((resolve) => fake.listen(0, '127.0.0.1', resolve))
    const address = fake.address()
    if (!address || typeof address === 'string') throw new Error('address')
    const result = await Promise.race([
      rpc('daemon/computer/register', { computer_id: c, listen_port: address.port }),
      new Promise<never>((_, reject) =>
        setTimeout(() => reject(new Error('register blocked')), 50),
      ),
    ])
    expect(result.response.status).toBe(200)
    releaseEnsure()
  })
})
