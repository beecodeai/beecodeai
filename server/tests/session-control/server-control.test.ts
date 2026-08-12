import { mkdtempSync, rmSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { buildApp } from '../../src/app-builder.js'
import { openDatabase, type ServerDatabase } from '../../src/db/database.js'
import { createServerDependencies } from '../../src/dependencies.js'
import { toNodeHandler } from '../../src/http-bridge.js'
import { createRouter } from '../../src/router-setup.js'

let root: string, db: ServerDatabase, server: Server, base: string
const daemons: Server[] = []
beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), 'control-'))
  db = openDatabase(join(root, 'db'))
  const deps = createServerDependencies(db, {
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
  db.close()
  rmSync(root, { recursive: true, force: true })
})
async function rpc(method: string, params: unknown = {}) {
  const response = await fetch(`${base}/api/${method}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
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
})
