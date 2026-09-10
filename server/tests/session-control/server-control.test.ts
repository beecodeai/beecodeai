import { mkdtempSync, rmSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { buildApp } from '../../src/app-builder.js'
import type { ServerDatabase } from '../../src/db/database.js'
import { createServerDependencies, type ServerDependencies } from '../../src/dependencies.js'
import { toNodeHandler } from '../../src/http-bridge.js'
import { createRouter } from '../../src/router-setup.js'
import { humanHeaders, seedHumanSession } from '../fixtures/human-session.js'
import { type OpenTestDatabase, openTestDatabase } from '../fixtures/postgres.js'

let root: string
let db: ServerDatabase
let target: OpenTestDatabase
let server: Server
let base: string
let deps: ServerDependencies
let humanToken: string
const daemons: Server[] = []
const INSTANCE_ID = 'instance-current'
const MACHINE = { platform: 'linux', arch: 'x64' } as const
const computerToken = (computerId: number) =>
  `${computerId}.${'A'.repeat(42)}${'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789_-'[computerId % 64]}`
beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), 'control-'))
  target = await openTestDatabase('server_control')
  db = target.database
  humanToken = await seedHumanSession(db, 'server-control')
  deps = createServerDependencies(db, {
    publicUrl: 'http://center.test',
    attachmentDir: join(root, 'a'),
    daemonTimeoutMs: 100,
    retryBaseMs: 10,
    retryMaxMs: 20,
  })
  const app = buildApp({ deps, router: createRouter() })
  server = createServer(toNodeHandler(app, deps))
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
  const a = server.address()
  if (!a || typeof a === 'string') throw 0
  base = `http://127.0.0.1:${a.port}`
})
afterEach(async () => {
  await new Promise<void>((r) => server.close(() => r()))
  await Promise.all(daemons.splice(0).map((s) => new Promise<void>((r) => s.close(() => r()))))
  await deps.coordinator.stop()
  await target.cleanup()
  rmSync(root, { recursive: true, force: true })
})
async function until(check: () => boolean | Promise<boolean>, timeoutMs = 500): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!(await check())) {
    if (Date.now() >= deadline) throw new Error('condition timeout')
    await new Promise((resolve) => setTimeout(resolve, 2))
  }
}

async function drainCoordinatorQueries(): Promise<void> {
  const coordinator = deps.coordinator as unknown as { queryJobs: Set<Promise<void>> }
  while (coordinator.queryJobs.size > 0) await Promise.allSettled([...coordinator.queryJobs])
}

async function rpc(method: string, params: unknown = {}, headers: Record<string, string> = {}) {
  const computerId = (params as { computerId?: unknown }).computerId
  if (
    (method === 'daemon/computer/register' || method === 'daemon/computer/heartbeat') &&
    typeof computerId === 'number'
  ) {
    const token = computerToken(computerId)
    await target.client.query(
      'UPDATE "computers" SET "computerToken"=COALESCE("computerToken",$1) WHERE "id"=$2',
      [token, computerId],
    )
    headers = { ...headers, authorization: `Computer ${token}` }
  }
  const response = await fetch(`${base}/api/${method}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...humanHeaders(humanToken), ...headers },
    body: JSON.stringify(params),
  })
  return { response, body: (await response.json()) as Record<string, unknown> }
}
async function daemon(computerId: number | string, seen: string[], instanceId = INSTANCE_ID) {
  const s = createServer(async (req, res) => {
    seen.push(req.url ?? '')
    const chunks = []
    for await (const c of req) chunks.push(c)
    const text = Buffer.concat(chunks).toString()
    const body = text ? JSON.parse(text) : undefined
    res.setHeader('content-type', 'application/json')
    if (req.url?.endsWith('/daemon/status'))
      res.end(JSON.stringify({ status: 'ok', computerId: computerId, instanceId }))
    else if (req.url?.endsWith('/computer/verify')) {
      if (body.computerId !== computerId) {
        res.statusCode = 403
        res.end(
          JSON.stringify({
            code: 'ComputerIdentityMismatch',
            message: 'Computer identity mismatch',
            data: { expectedComputerId: computerId, actualComputerId: body.computerId },
          }),
        )
      } else if (body.instanceId !== instanceId) {
        res.statusCode = 409
        res.end(
          JSON.stringify({
            code: 'DaemonInstanceMismatch',
            message: 'Daemon instance mismatch',
            data: { expectedInstanceId: instanceId, actualInstanceId: body.instanceId },
          }),
        )
      } else res.end(JSON.stringify({ success: true }))
    } else if (req.url?.endsWith('/session/ensure'))
      res.end(JSON.stringify({ status: 'accepted', lastStatus: 'preparing' }))
    else if (req.url?.endsWith('/session/eventsAvailable'))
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
  it('registers only after status identity verification and keeps list/get center-only', async () => {
    const c = (await rpc('computer/create', { name: 'C' })).body.computerId as number
    const seen: string[] = []
    const port = await daemon(c, seen)
    const registered = await rpc('daemon/computer/register', {
      computerId: c,
      instanceId: INSTANCE_ID,
      daemonUrl: `http://127.0.0.1:${port}`,
      ...MACHINE,
      futureExtension: true,
    })
    expect(registered.response.status).toBe(200)
    expect(registered.body).toEqual({ ok: true, computerId: c })
    expect(
      await target.one('SELECT "daemonEndpoint","platform","arch" FROM "computers" WHERE id=$1', [
        c,
      ]),
    ).toEqual({ daemonEndpoint: `http://127.0.0.1:${port}`, platform: 'linux', arch: 'x64' })
    const before = seen.length
    await rpc('session/list', {})
    expect(seen).toHaveLength(before)
  })
  it('records a successful existing Daemon RPC as fresh Computer evidence', async () => {
    const c = (await rpc('computer/create', { name: 'C' })).body.computerId as number
    const seen: string[] = []
    const port = await daemon(c, seen)
    await rpc('daemon/computer/register', {
      computerId: c,
      instanceId: INSTANCE_ID,
      daemonUrl: `http://127.0.0.1:${port}`,
      ...MACHINE,
    })
    await target.client.query('UPDATE "computers" SET "lastSeenAt"=NULL WHERE id=$1', [c])

    const result = await rpc('computer/status', { computerId: c })

    expect(result.response.status).toBe(200)
    await until(async () =>
      Boolean(
        (
          await target.one<{ lastSeenAt: string | null }>(
            'SELECT "lastSeenAt"::text AS "lastSeenAt" FROM "computers" WHERE id=$1',
            [c],
          )
        )?.lastSeenAt,
      ),
    )
  })
  it('atomically plans desired sessions and dispatches ensure after commit', async () => {
    const c = (await rpc('computer/create', { name: 'C' })).body.computerId as number
    const seen: string[] = []
    const port = await daemon(c, seen)
    await rpc('daemon/computer/register', {
      computerId: c,
      instanceId: INSTANCE_ID,
      daemonUrl: `http://127.0.0.1:${port}`,
      ...MACHINE,
    })
    await rpc('agent/create', { name: 'Fixture agent a1', computerId: c, runtimeType: 'claude' })
    await rpc('repo/create', {
      name: 'Fixture repo r1',
      repoType: 'git',
      gitUrl: 'git@example.com:r1.git',
    })
    const t = (await rpc('task/create', { repoId: 1, title: 'T' })).body as { id: string }
    await rpc('task/updateAgents', {
      id: t.id,
      changes: [{ action: 'assign_agent', agentId: 1 }],
    })
    await until(() => seen.includes('/api/daemon/session/ensure'))
    expect((await rpc('session/list', {})).body.items).toHaveLength(1)
    expect(seen).toContain('/api/daemon/session/ensure')
  })
  it('stops an active Session immediately when its Agent is paused', async () => {
    const c = (await rpc('computer/create', { name: 'C' })).body.computerId as number
    const seen: string[] = []
    const port = await daemon(c, seen)
    await rpc('daemon/computer/register', {
      computerId: c,
      instanceId: INSTANCE_ID,
      daemonUrl: `http://127.0.0.1:${port}`,
      ...MACHINE,
    })
    await rpc('agent/create', { name: 'Fixture agent a1', computerId: c, runtimeType: 'claude' })
    await rpc('repo/create', {
      name: 'Fixture repo r1',
      repoType: 'git',
      gitUrl: 'git@example.com:r1.git',
    })
    const t = (await rpc('task/create', { repoId: 1, title: 'T' })).body as { id: number }
    await rpc('task/updateAgents', {
      id: t.id,
      changes: [{ action: 'assign_agent', agentId: 1 }],
    })
    await until(() => seen.includes('/api/daemon/session/ensure'))

    const sessionBeforePause = (
      (await rpc('session/list', { taskId: t.id })).body.items as Array<{ id: number }>
    )[0]?.id
    expect(sessionBeforePause).toBeDefined()

    await rpc('task/updateAgents', {
      id: t.id,
      changes: [{ action: 'pause_agent', agentId: 1 }],
    })

    await until(() => seen.includes('/api/daemon/session/stop'))
    expect(seen).toContain('/api/daemon/session/stop')
    expect((await rpc('session/list', { taskId: t.id })).body.items).toMatchObject([
      { desiredState: 'ended', desiredReason: 'agent_paused' },
    ])

    const beforePausedComment = seen.length
    await rpc('comment/create', { taskId: t.id, content: 'queued while paused' })
    await drainCoordinatorQueries()
    expect(seen.slice(beforePausedComment)).not.toContain('/api/daemon/session/eventsAvailable')

    const beforeResume = seen.length
    await rpc('task/updateAgents', {
      id: t.id,
      changes: [{ action: 'resume_agent', agentId: 1 }],
    })
    await until(
      () =>
        seen.slice(beforeResume).includes('/api/daemon/session/ensure') &&
        seen.slice(beforeResume).includes('/api/daemon/session/eventsAvailable'),
    )
    expect(
      (await rpc('session/list', { taskId: t.id, desiredState: 'active' })).body.items,
    ).toMatchObject([{ id: sessionBeforePause, desiredState: 'active' }])
  })
  it('preserves a candidate Computer identity error without overwriting the prior endpoint', async () => {
    const c = (await rpc('computer/create', { name: 'C' })).body.computerId as number
    const goodSeen: string[] = []
    const goodPort = await daemon(c, goodSeen)
    await rpc('daemon/computer/register', {
      computerId: c,
      instanceId: INSTANCE_ID,
      daemonUrl: `http://127.0.0.1:${goodPort}`,
      ...MACHINE,
    })
    const wrongSeen: string[] = []
    const wrongPort = await daemon(c + 1, wrongSeen)
    const failed = await rpc('daemon/computer/register', {
      computerId: c,
      instanceId: INSTANCE_ID,
      daemonUrl: `http://127.0.0.1:${wrongPort}`,
      ...MACHINE,
    })
    expect(failed.response.status).toBe(403)
    expect(failed.body).toEqual({
      code: 'ComputerIdentityMismatch',
      message: 'Computer identity mismatch',
      data: { expectedComputerId: c + 1, actualComputerId: c },
    })
    expect(await target.one('SELECT "daemonEndpoint" FROM "computers" WHERE id=$1', [c])).toEqual({
      daemonEndpoint: `http://127.0.0.1:${goodPort}`,
    })
  })

  it('preserves a candidate Daemon instance error without overwriting the prior endpoint', async () => {
    const c = (await rpc('computer/create', { name: 'C' })).body.computerId as number
    const goodPort = await daemon(c, [], INSTANCE_ID)
    await rpc('daemon/computer/register', {
      computerId: c,
      instanceId: INSTANCE_ID,
      daemonUrl: `http://127.0.0.1:${goodPort}`,
      ...MACHINE,
    })
    const wrongPort = await daemon(c, [], 'instance-other')
    const failed = await rpc('daemon/computer/register', {
      computerId: c,
      instanceId: INSTANCE_ID,
      daemonUrl: `http://127.0.0.1:${wrongPort}`,
      ...MACHINE,
    })
    expect(failed.response.status).toBe(409)
    expect(failed.body).toEqual({
      code: 'DaemonInstanceMismatch',
      message: 'Daemon instance mismatch',
      data: { expectedInstanceId: 'instance-other', actualInstanceId: INSTANCE_ID },
    })
    expect(await target.one('SELECT "daemonEndpoint" FROM "computers" WHERE id=$1', [c])).toEqual({
      daemonEndpoint: `http://127.0.0.1:${goodPort}`,
    })
  })

  it('keeps the healthy current Daemon when another instance tries to register', async () => {
    const c = (await rpc('computer/create', { name: 'C' })).body.computerId as number
    const currentPort = await daemon(c, [], 'instance-current')
    await rpc('daemon/computer/register', {
      computerId: c,
      instanceId: 'instance-current',
      daemonUrl: `http://127.0.0.1:${currentPort}`,
      ...MACHINE,
    })
    const challengerPort = await daemon(c, [], 'instance-challenger')

    const challenged = await rpc('daemon/computer/register', {
      computerId: c,
      instanceId: 'instance-challenger',
      daemonUrl: `http://127.0.0.1:${challengerPort}`,
      ...MACHINE,
    })

    expect(challenged.response.status).toBe(409)
    expect(challenged.body.code).toBe('DaemonInstanceSuperseded')
    expect(
      await target.one('SELECT "daemonEndpoint","instanceId" FROM "computers" WHERE id=$1', [c]),
    ).toEqual({
      daemonEndpoint: `http://127.0.0.1:${currentPort}`,
      instanceId: 'instance-current',
    })
  })

  it('updates the endpoint when the same Daemon instance reports a new URL', async () => {
    const c = (await rpc('computer/create', { name: 'C' })).body.computerId as number
    const currentPort = await daemon(c, [], 'instance-current')
    await rpc('daemon/computer/register', {
      computerId: c,
      instanceId: 'instance-current',
      daemonUrl: `http://127.0.0.1:${currentPort}`,
      ...MACHINE,
    })
    const newPort = await daemon(c, [], 'instance-current')

    const heartbeat = await rpc('daemon/computer/heartbeat', {
      computerId: c,
      instanceId: 'instance-current',
      daemonUrl: `http://127.0.0.1:${newPort}`,
      ...MACHINE,
      reportSeq: 1,
      sessions: [],
    })

    expect(heartbeat.response.status).toBe(200)
    expect(
      await target.one(
        'SELECT "daemonEndpoint","instanceId","platform","arch" FROM "computers" WHERE id=$1',
        [c],
      ),
    ).toEqual({
      daemonEndpoint: `http://127.0.0.1:${newPort}`,
      instanceId: 'instance-current',
      platform: 'linux',
      arch: 'x64',
    })
  })

  it('fails only in-flight Sessions when a new Daemon instance takes over', async () => {
    const c = (await rpc('computer/create', { name: 'C' })).body.computerId as number
    const currentPort = await daemon(c, [], 'instance-current')
    await rpc('daemon/computer/register', {
      computerId: c,
      instanceId: 'instance-current',
      daemonUrl: `http://127.0.0.1:${currentPort}`,
      ...MACHINE,
    })
    await target.client.query(
      `INSERT INTO "sessions" ("id","taskId","agentId","computerId","desiredState","lastStatus","lastStatusAt","createdAt","updatedAt") VALUES
        (101,101,101,$1,'active','preparing',1,1,1),
        (102,102,102,$1,'active','turn_running',1,1,1),
        (103,103,103,$1,'active','idle',1,1,1),
        (104,104,104,$1,'active','turn_error',1,1,1),
        (105,105,105,$1,'active','failed',1,1,1),
        (106,106,106,$1,'active',NULL,NULL,1,1),
        (107,107,107,$1,'ended','turn_running',1,1,1)`,
      [c],
    )
    await target.client.query(
      `UPDATE "computers" SET "daemonEndpoint"='http://127.0.0.1:1' WHERE "id"=$1`,
      [c],
    )
    const nextSeen: string[] = []
    const nextPort = await daemon(c, nextSeen, 'instance-next')

    const registered = await rpc('daemon/computer/register', {
      computerId: c,
      instanceId: 'instance-next',
      daemonUrl: `http://127.0.0.1:${nextPort}`,
      ...MACHINE,
    })

    expect(registered.response.status).toBe(200)
    const statuses = await target.client.query<{ id: number; lastStatus: string | null }>(
      `SELECT "id","lastStatus" FROM "sessions" WHERE "computerId"=$1 ORDER BY "id"`,
      [c],
    )
    expect(statuses.rows).toEqual([
      { id: 101, lastStatus: 'failed' },
      { id: 102, lastStatus: 'failed' },
      { id: 103, lastStatus: 'idle' },
      { id: 104, lastStatus: 'turn_error' },
      { id: 105, lastStatus: 'failed' },
      { id: 106, lastStatus: null },
      { id: 107, lastStatus: 'turn_running' },
    ])
    await drainCoordinatorQueries()
    expect(nextSeen).not.toContain('/api/daemon/session/ensure')
  })

  it('does not fail Sessions when the same Daemon instance only changes endpoint', async () => {
    const c = (await rpc('computer/create', { name: 'C' })).body.computerId as number
    const currentPort = await daemon(c, [], 'instance-current')
    await rpc('daemon/computer/register', {
      computerId: c,
      instanceId: 'instance-current',
      daemonUrl: `http://127.0.0.1:${currentPort}`,
      ...MACHINE,
    })
    await target.client.query(
      `INSERT INTO "sessions" ("id","taskId","agentId","computerId","desiredState","lastStatus","lastStatusAt","createdAt","updatedAt")
       VALUES (101,101,101,$1,'active','turn_running',1,1,1)`,
      [c],
    )
    const nextPort = await daemon(c, [], 'instance-current')

    const heartbeat = await rpc('daemon/computer/heartbeat', {
      computerId: c,
      instanceId: 'instance-current',
      daemonUrl: `http://127.0.0.1:${nextPort}`,
      ...MACHINE,
      reportSeq: 1,
      sessions: [],
    })

    expect(heartbeat.response.status).toBe(200)
    expect(await target.one('SELECT "lastStatus" FROM "sessions" WHERE "id"=101')).toEqual({
      lastStatus: 'turn_running',
    })
  })

  it('restores missing registration and applies the same heartbeat snapshot', async () => {
    const c = (await rpc('computer/create', { name: 'C' })).body.computerId as number
    const port = await daemon(c, [], 'instance-current')

    const heartbeat = await rpc('daemon/computer/heartbeat', {
      computerId: c,
      instanceId: 'instance-current',
      daemonUrl: `http://127.0.0.1:${port}`,
      ...MACHINE,
      reportSeq: 7,
      sessions: [],
    })

    expect(heartbeat.response.status).toBe(200)
    expect(heartbeat.body).toEqual({ status: 'acknowledged', reportSeq: 7 })
    expect(
      await target.one(
        'SELECT "daemonEndpoint","instanceId","platform","arch","lastSeenAt" IS NOT NULL AS seen,"lastReportSeq" FROM "computers" WHERE id=$1',
        [c],
      ),
    ).toEqual({
      daemonEndpoint: `http://127.0.0.1:${port}`,
      instanceId: 'instance-current',
      platform: 'linux',
      arch: 'x64',
      seen: true,
      lastReportSeq: '7',
    })
  })
  it('keeps committed desired state when post-commit delivery fails', async () => {
    const c = (await rpc('computer/create', { name: 'C' })).body.computerId as number
    const failing = createServer(async (req, res) => {
      const chunks = []
      for await (const chunk of req) chunks.push(chunk)
      res.setHeader('content-type', 'application/json')
      if (req.url?.endsWith('/computer/verify')) res.end(JSON.stringify({ success: true }))
      else {
        res.statusCode = 503
        res.end(JSON.stringify({ code: 'Busy', message: 'offline' }))
      }
    })
    daemons.push(failing)
    await new Promise<void>((r) => failing.listen(0, '127.0.0.1', r))
    const address = failing.address()
    if (!address || typeof address === 'string') throw 0
    await rpc('daemon/computer/register', {
      computerId: c,
      instanceId: INSTANCE_ID,
      daemonUrl: `http://127.0.0.1:${address.port}`,
      ...MACHINE,
    })
    await rpc('agent/create', { name: 'Fixture agent a1', computerId: c, runtimeType: 'claude' })
    await rpc('repo/create', {
      name: 'Fixture repo r1',
      repoType: 'git',
      gitUrl: 'git@example.com:r1.git',
    })
    const t = (await rpc('task/create', { repoId: 1, title: 'T' })).body as { id: string }
    expect(
      (
        await rpc('task/updateAgents', {
          id: t.id,
          changes: [{ action: 'assign_agent', agentId: 1 }],
        })
      ).response.status,
    ).toBe(200)
    expect((await rpc('session/list', { taskId: t.id })).body.items).toMatchObject([
      { desiredState: 'active' },
    ])
  })
  it('closes then reopens with a new session id and does not wait for event delivery', async () => {
    const c = (await rpc('computer/create', { name: 'C' })).body.computerId as number
    const seen: string[] = []
    const port = await daemon(c, seen)
    await rpc('daemon/computer/register', {
      computerId: c,
      instanceId: INSTANCE_ID,
      daemonUrl: `http://127.0.0.1:${port}`,
      ...MACHINE,
    })
    await rpc('agent/create', { name: 'Fixture agent a1', computerId: c, runtimeType: 'claude' })
    await rpc('repo/create', {
      name: 'Fixture repo r1',
      repoType: 'git',
      gitUrl: 'git@example.com:r1.git',
    })
    const t = (await rpc('task/create', { repoId: 1, title: 'T' })).body as { id: string }
    await rpc('task/updateAgents', {
      id: t.id,
      changes: [{ action: 'assign_agent', agentId: 1 }],
    })
    const first = (
      (await rpc('session/list', { taskId: t.id })).body.items as Array<{ id: string }>
    )[0]?.id
    await rpc('task/close', { id: t.id })
    await until(() => seen.includes('/api/daemon/session/stop'))
    expect(seen).toContain('/api/daemon/session/stop')
    await rpc('task/reopen', { id: t.id })
    const active = (
      (await rpc('session/list', { taskId: t.id, desiredState: 'active' })).body.items as Array<{
        id: string
      }>
    )[0]?.id
    expect(active).not.toBe(first)
  })
  it('computer delete soft-deletes its agents, clears membership, and stops after commit', async () => {
    const c = (await rpc('computer/create', { name: 'C' })).body.computerId as number
    const seen: string[] = []
    const port = await daemon(c, seen)
    await rpc('daemon/computer/register', {
      computerId: c,
      instanceId: INSTANCE_ID,
      daemonUrl: `http://127.0.0.1:${port}`,
      ...MACHINE,
    })
    await rpc('agent/create', { name: 'Fixture agent a1', computerId: c, runtimeType: 'claude' })
    await rpc('repo/create', {
      name: 'Fixture repo r1',
      repoType: 'git',
      gitUrl: 'git@example.com:r1.git',
    })
    const t = (await rpc('task/create', { repoId: 1, title: 'T' })).body as { id: string }
    await rpc('task/updateAgents', {
      id: t.id,
      changes: [{ action: 'assign_agent', agentId: 1 }],
    })
    const session = (
      (await rpc('session/list', { taskId: t.id })).body.items as Array<{ id: number }>
    )[0]
    if (!session) throw new Error('expected Session')
    const published: unknown[] = []
    const unsubscribe = deps.globalEvents.subscribe((event) => published.push(event))
    const diagnosticBeforeDelete = await target.one(
      'SELECT "id","ownerUserId","name","daemonEndpoint","instanceId","platform","arch","lastReportSeq","createdAt" FROM "computers" WHERE "id"=$1',
      [c],
    )
    await rpc('computer/delete', { id: c })
    await until(() => seen.includes('/api/daemon/session/stop'))
    expect(seen.filter((path) => path === '/api/daemon/session/stop')).toHaveLength(1)
    expect((await rpc('task/get', { id: t.id })).body).toMatchObject({
      agentIds: [],
      executorAgentId: null,
      reviewerAgentId: null,
    })
    expect((await rpc('agent/list')).body).toEqual({ items: [] })
    expect(await target.one('SELECT * FROM "computers" WHERE "id"=$1', [c])).toMatchObject({
      ...diagnosticBeforeDelete,
      name: `C #${c}`,
      enrollmentCode: null,
      enrollmentExpiresAt: null,
      computerToken: null,
      lastSeenAt: expect.any(String),
      deletedAt: expect.any(String),
    })
    expect(
      await target.one('SELECT "desiredReason" FROM "sessions" WHERE "id"=$1', [session.id]),
    ).toEqual({ desiredReason: 'computer_deleted' })
    expect(published).toEqual([
      { type: 'task.updated', taskId: Number(t.id) },
      { type: 'session.updated', sessionId: session.id, taskId: Number(t.id) },
    ])
    await rpc('computer/delete', { id: c })
    expect(published).toHaveLength(2)
    const rejected = await fetch(`${base}/api/daemon/credential/materialize`, {
      method: 'POST',
      headers: {
        authorization: `Computer ${computerToken(c)}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({}),
    })
    expect(rejected.status).toBe(409)
    expect(await rejected.json()).toMatchObject({
      code: 'ComputerDeleted',
      data: { computerId: c },
    })

    for (const method of ['register', 'heartbeat']) {
      const response = await fetch(`${base}/api/daemon/computer/${method}`, {
        method: 'POST',
        headers: {
          authorization: `Computer ${computerToken(c)}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify(
          method === 'register'
            ? {
                computerId: c,
                instanceId: INSTANCE_ID,
                daemonUrl: `http://127.0.0.1:${port}`,
                ...MACHINE,
              }
            : {
                computerId: c,
                instanceId: INSTANCE_ID,
                daemonUrl: `http://127.0.0.1:${port}`,
                ...MACHINE,
                reportSeq: 1,
                sessions: [],
              },
        ),
      })
      expect(response.status).toBe(409)
      expect(await response.json()).toMatchObject({
        code: 'ComputerDeleted',
        data: { computerId: c },
      })
    }
    expect((await rpc('computer/create', { name: 'C' })).response.status).toBe(200)
    unsubscribe()
    expect(seen).toContain('/api/daemon/session/stop')
  })

  it('does not mistake an invalid Computer token for a deleted Computer', async () => {
    const c = (await rpc('computer/create', { name: 'C' })).body.computerId as number
    await target.client.query('UPDATE "computers" SET "computerToken"=$1 WHERE "id"=$2', [
      computerToken(c),
      c,
    ])
    const response = await fetch(`${base}/api/daemon/computer/register`, {
      method: 'POST',
      headers: {
        authorization: `Computer ${c}.${'Z'.repeat(43)}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        computerId: c,
        instanceId: INSTANCE_ID,
        daemonUrl: 'http://127.0.0.1:9690',
        ...MACHINE,
      }),
    })

    expect(response.status).toBe(401)
    expect(await response.json()).toMatchObject({ code: 'ComputerTokenInvalid' })
    expect(await target.one('SELECT "deletedAt" FROM "computers" WHERE "id"=$1', [c])).toEqual({
      deletedAt: null,
    })
  })

  it('ends every active Session on the deleted Computer even outside an open Task relation', async () => {
    const c = (await rpc('computer/create', { name: 'C' })).body.computerId as number
    await rpc('agent/create', { name: 'Fixture agent a1', computerId: c, runtimeType: 'claude' })
    await rpc('repo/create', {
      name: 'Fixture repo r1',
      repoType: 'git',
      gitUrl: 'git@example.com:r1.git',
    })
    const task = (await rpc('task/create', { repoId: 1, title: 'T' })).body as { id: number }
    await rpc('task/updateAgents', {
      id: task.id,
      changes: [{ action: 'assign_agent', agentId: 1 }],
    })
    const session = (
      (await rpc('session/list', { taskId: task.id })).body.items as Array<{ id: number }>
    )[0]
    if (!session) throw new Error('expected Session')
    await target.client.query('UPDATE "tasks" SET "status"=$1,"closedAt"=$2 WHERE "id"=$3', [
      'closed',
      Date.now(),
      task.id,
    ])

    expect((await rpc('computer/delete', { id: c })).response.status).toBe(200)
    expect(
      await target.one('SELECT "desiredState","desiredReason" FROM "sessions" WHERE "id"=$1', [
        session.id,
      ]),
    ).toEqual({ desiredState: 'ended', desiredReason: 'computer_deleted' })
  })

  it('returns after central deletion while an unresponsive Daemon stop times out once', async () => {
    const c = (await rpc('computer/create', { name: 'C' })).body.computerId as number
    let stopCalls = 0
    const hanging = createServer(async (req, res) => {
      const chunks = []
      for await (const chunk of req) chunks.push(chunk)
      const body = JSON.parse(Buffer.concat(chunks).toString()) as {
        computerId?: number
        instanceId?: string
      }
      res.setHeader('content-type', 'application/json')
      if (req.url?.endsWith('/computer/verify')) {
        res.end(JSON.stringify({ success: true }))
        return
      }
      if (req.url?.endsWith('/session/stop')) {
        stopCalls++
        return
      }
      res.end(JSON.stringify({ status: 'ok', body }))
    })
    daemons.push(hanging)
    await new Promise<void>((resolve) => hanging.listen(0, '127.0.0.1', resolve))
    const address = hanging.address()
    if (!address || typeof address === 'string') throw new Error('Daemon has no address')
    await rpc('daemon/computer/register', {
      computerId: c,
      instanceId: INSTANCE_ID,
      daemonUrl: `http://127.0.0.1:${address.port}`,
      ...MACHINE,
    })
    await rpc('agent/create', { name: 'Fixture agent a1', computerId: c, runtimeType: 'claude' })
    await rpc('repo/create', {
      name: 'Fixture repo r1',
      repoType: 'git',
      gitUrl: 'git@example.com:r1.git',
    })
    const task = (await rpc('task/create', { repoId: 1, title: 'T' })).body as { id: number }
    await rpc('task/updateAgents', {
      id: task.id,
      changes: [{ action: 'assign_agent', agentId: 1 }],
    })

    const deleted = await rpc('computer/delete', { id: c })
    expect(deleted.response.status).toBe(200)
    expect(deleted.body).toEqual({ deleted: true })
    expect(
      await target.one('SELECT "deletedAt","computerToken" FROM "computers" WHERE "id"=$1', [c]),
    ).toEqual({ deletedAt: expect.any(String), computerToken: null })
    await until(() => stopCalls === 1)
    await new Promise((resolve) => setTimeout(resolve, 250))
    expect(stopCalls).toBe(1)
  })
  it('accepts an unknown register extension and routes through the declared daemon URL', async () => {
    const c = (await rpc('computer/create', { name: 'C' })).body.computerId as number
    const seen: string[] = []
    const port = await daemon(c, seen)
    const registered = await rpc('daemon/computer/register', {
      computerId: c,
      instanceId: INSTANCE_ID,
      daemonUrl: `http://127.0.0.1:${port}`,
      ...MACHINE,
      futureExtension: { value: true },
    })
    expect(registered.response.status).toBe(200)
    expect(registered.body).toEqual({ ok: true, computerId: c })
    expect(await target.one('SELECT "daemonEndpoint" FROM "computers" WHERE id=$1', [c])).toEqual({
      daemonEndpoint: `http://127.0.0.1:${port}`,
    })
  })

  it('requires platform and architecture on explicit Daemon registration', async () => {
    const c = (await rpc('computer/create', { name: 'C' })).body.computerId as number
    const result = await rpc('daemon/computer/register', {
      computerId: c,
      instanceId: INSTANCE_ID,
      daemonUrl: 'http://127.0.0.1:9690',
    })

    expect(result.response.status).toBe(400)
    expect(result.body.code).toBe('InvalidParams')
  })

  it('rejects daemon URLs that are not plain HTTP origins', async () => {
    const c = (await rpc('computer/create', { name: 'C' })).body.computerId as number
    for (const daemonUrl of [
      'ftp://127.0.0.1:9690',
      'http://user:pass@127.0.0.1:9690',
      'http://127.0.0.1:9690/path',
      'http://127.0.0.1:9690?query=1',
      'http://127.0.0.1:9690#fragment',
    ]) {
      const result = await rpc('daemon/computer/register', {
        computerId: c,
        instanceId: INSTANCE_ID,
        daemonUrl,
        ...MACHINE,
      })
      expect(result.response.status, daemonUrl).toBe(400)
      expect(result.body.code, daemonUrl).toBe('InvalidDaemonUrl')
    }
  })

  it('rejects the old listenPort-only contract even with a forged peer header', async () => {
    const c = (await rpc('computer/create', { name: 'C' })).body.computerId as number
    const registered = await rpc(
      'daemon/computer/register',
      { computerId: c, listenPort: 9690 },
      { 'x-beecodeai-peer-ip': '127.0.0.1' },
    )
    expect(registered.response.status).toBe(400)
    expect(registered.body.code).toBe('InvalidParams')
  })

  it('does not dispatch when the desired-state transaction rolls back', async () => {
    const c = (await rpc('computer/create', { name: 'C' })).body.computerId as number
    const seen: string[] = []
    const port = await daemon(c, seen)
    await rpc('daemon/computer/register', {
      computerId: c,
      instanceId: INSTANCE_ID,
      daemonUrl: `http://127.0.0.1:${port}`,
      ...MACHINE,
    })
    await rpc('agent/create', { name: 'Fixture agent a1', computerId: c, runtimeType: 'claude' })
    await rpc('repo/create', {
      name: 'Fixture repo r1',
      repoType: 'git',
      gitUrl: 'git@example.com:r1.git',
    })
    const t = (await rpc('task/create', { repoId: 1, title: 'T' })).body as { id: string }
    const before = seen.length
    await target.client.query(
      'ALTER TABLE "sessions" ADD CONSTRAINT test_reject_session CHECK (false) NOT VALID',
    )
    const failed = await rpc('task/updateAgents', {
      id: t.id,
      changes: [{ action: 'assign_agent', agentId: 1 }],
    })
    expect(failed.response.status).toBe(400)
    expect(failed.body.code).toBe('InvalidParams')
    expect(seen).toHaveLength(before)
    expect((await rpc('session/list', { taskId: t.id })).body.items).toEqual([])
  })

  it('does not dispatch an active Session after Daemon registration', async () => {
    const c = (await rpc('computer/create', { name: 'C' })).body.computerId as number
    await target.client.query(
      `INSERT INTO "repos" ("id","name","repoType","gitUrl","createdAt","updatedAt") VALUES (1,'Repo 1','git','x',1,1)`,
    )
    await target.client.query(
      `INSERT INTO "agents" ("id","name","computerId","memoryPoolId","runtimeType","createdAt","updatedAt") VALUES (1,'Agent 1',$1,1,'claude',1,1)`,
      [c],
    )
    await target.client.query(
      `INSERT INTO "tasks" ("id","repoId","title","description","status","agentIds","createdAt","updatedAt") VALUES (1,1,'T','','open','[1]'::jsonb,1,1)`,
    )
    await target.client.query(
      `INSERT INTO "sessions" ("id","taskId","agentId","computerId","desiredState","createdAt","updatedAt") VALUES (1,1,1,$1,'active',1,1)`,
      [c],
    )
    const seen: string[] = []
    const fake = createServer(async (req, res) => {
      seen.push(req.url ?? '')
      for await (const _chunk of req) {
        /* drain */
      }
      res.setHeader('content-type', 'application/json')
      if (req.url?.endsWith('/computer/verify')) res.end(JSON.stringify({ success: true }))
      else res.end(JSON.stringify({ status: 'accepted' }))
    })
    daemons.push(fake)
    await new Promise<void>((resolve) => fake.listen(0, '127.0.0.1', resolve))
    const address = fake.address()
    if (!address || typeof address === 'string') throw new Error('address')
    const register = await rpc('daemon/computer/register', {
      computerId: c,
      instanceId: INSTANCE_ID,
      daemonUrl: `http://127.0.0.1:${address.port}`,
      ...MACHINE,
    })
    await drainCoordinatorQueries()

    expect(register.response.status).toBe(200)
    expect(seen).toEqual(['/api/daemon/computer/verify'])
  })
})
