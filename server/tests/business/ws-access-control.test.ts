import { createHash } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { WebSocket } from 'ws'
import { AccessChanges } from '../../src/access-changes.js'
import { buildApp } from '../../src/app-builder.js'
import { computerTokenHash } from '../../src/computer-token.js'
import type { ServerDatabase } from '../../src/db/database.js'
import { createServerDependencies, type ServerDependencies } from '../../src/dependencies.js'
import { toNodeHandler } from '../../src/http-bridge.js'
import { provisionInitialOwner } from '../../src/owner-provisioning.js'
import { createRouter } from '../../src/router-setup.js'
import { attachStreamWebSocket } from '../../src/ws-stream.js'
import { createTestDaemonTransport, setTestDaemonEndpoint } from '../fixtures/daemon-transport.js'
import { type OpenTestDatabase, openTestDatabase } from '../fixtures/postgres.js'
import { encryptSeededSecrets } from '../fixtures/secrets.js'

type Human = { token: string; userId: number; authSessionId: number }
type WsFrame = Record<string, any>

describe('WS subscription access control', () => {
  let target: OpenTestDatabase
  let db: ServerDatabase
  let deps: ServerDependencies
  let server: Server
  let base: string
  let root: string
  let closeRelay: () => Promise<void>
  let adminToken: string
  let peers: Server[]
  let afterAuthorizeHook: ((kind: 'session' | 'task', id: number) => Promise<void>) | undefined

  const rpc = async (
    method: string,
    body: unknown = {},
    token?: string,
  ): Promise<{ status: number; body: Record<string, any> }> => {
    const headers: Record<string, string> = { 'content-type': 'application/json' }
    if (token) headers.authorization = `Bearer ${token}`
    const response = await fetch(`${base}/api/${method}`, {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
    })
    return { status: response.status, body: (await response.json()) as Record<string, any> }
  }

  const seedHuman = async (account: string, displayName: string, byte: number): Promise<Human> => {
    const token = Buffer.alloc(32, byte).toString('base64url')
    const tokenHash = createHash('sha256').update(token, 'utf8').digest()
    const now = Date.now()
    const user = await target.one<{ id: number }>(
      'INSERT INTO "users" ("account","displayName","status","passwordHash","createdAt","updatedAt") VALUES ($1,$2,$3,$4,$5,$5) RETURNING "id"',
      [account, displayName, 'active', 'test-only', now],
    )
    const authSession = await target.one<{ id: number }>(
      'INSERT INTO "authSessions" ("userId","tokenHash","createdAt") VALUES ($1,$2,$3) RETURNING "id"',
      [user?.id, tokenHash, now],
    )
    if (!user || !authSession) throw new Error('failed to seed Human session')
    await target.query(
      'INSERT INTO "teams" ("ownerUserId","name","createdAt","updatedAt") VALUES ($1,$2,$3,$3)',
      [user.id, `personal-${user.id}`, now],
    )
    return { token, userId: user.id, authSessionId: authSession.id }
  }

  const connect = (token: string) =>
    new Promise<WebSocket>((resolve, reject) => {
      const ws = new WebSocket(`${base.replace('http:', 'ws:')}/api/ws/stream`, [
        'beecodeai.session',
        `beecodeai.token.${token}`,
      ])
      ws.once('open', () => resolve(ws))
      ws.once('error', reject)
    })

  const waitFor = async (check: () => boolean, timeoutMs = 3000) => {
    const deadline = Date.now() + timeoutMs
    while (!check()) {
      if (Date.now() >= deadline) throw new Error('condition timeout')
      await new Promise((resolve) => setTimeout(resolve, 5))
    }
  }

  const waitClose = (ws: WebSocket) =>
    new Promise<number>((resolve) => ws.once('close', (code) => resolve(code)))

  const frames = (ws: WebSocket) => {
    const out: WsFrame[] = []
    ws.on('message', (raw) => out.push(JSON.parse(raw.toString()) as WsFrame))
    return out
  }

  const fakeDaemon = async () => {
    const s = createServer(async (req, res) => {
      for await (const chunk of req) void chunk
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      const payload = { sessionId: 1, seq: 1, type: 'UserPrompt', data: { text: 'hello' } }
      res.write(`id: 1\nevent: session-message\ndata: ${JSON.stringify(payload)}\n\n`)
    })
    peers.push(s)
    await new Promise<void>((resolve) => s.listen(0, '127.0.0.1', resolve))
    const address = s.address()
    if (!address || typeof address === 'string') throw new Error('missing fake daemon address')
    return `http://127.0.0.1:${address.port}`
  }

  const seedWorld = async (endpoint: string, computerOwner: number, repoOwner: number) => {
    await target.query(
      'INSERT INTO "computers" ("id","ownerUserId","name","tokenHash","createdAt","updatedAt") VALUES (1,$1,$2,$3,1,1)',
      [computerOwner, 'C', computerTokenHash(`1.${Buffer.alloc(32, 0x71).toString('base64url')}`)],
    )
    setTestDaemonEndpoint(1, endpoint)
    await target.query(
      'INSERT INTO "agents" ("id","name","computerId","runtimeType","createdAt","updatedAt") VALUES (2,$1,1,$2,1,1)',
      ['Agent 2', 'claude'],
    )
    await target.query(
      'INSERT INTO "repos" ("id","name","repoType","gitUrl","teamId","createdAt","updatedAt") VALUES (1,$1,$2,$3,(SELECT "id" FROM "teams" WHERE "ownerUserId"=$4 AND "name" LIKE \'personal-%\' ORDER BY "id" LIMIT 1),1,1)',
      ['Repo 1', 'git', 'git@example.test:repo.git', repoOwner],
    )
    await target.query(
      'INSERT INTO "tasks" ("id","repoId","teamId","title","description","status","createdAt","updatedAt") VALUES (1,1,(SELECT "teamId" FROM "repos" WHERE "id"=1),$1,$2,$3,1,1)',
      ['T', '', 'open'],
    )
    await target.query(
      'INSERT INTO "sessions" ("id","taskId","agentId","computerId","desiredState","lastStatus","lastStatusAt","createdAt","updatedAt") VALUES (1,1,2,1,$1,$2,1,1,1)',
      ['active', 'idle'],
    )
    await target.syncIdentities()
    await encryptSeededSecrets(target.database.orm)
  }

  const setupWorld = async (computerOwner: number, repoOwner: number) => {
    const endpoint = await fakeDaemon()
    await seedWorld(endpoint, computerOwner, repoOwner)
  }

  const addMember = async (repoId: number, userId: number) => {
    const repo = await rpc('repo/get', { id: repoId }, adminToken)
    return rpc('team/addMember', { teamId: repo.body.teamId, userId }, adminToken)
  }

  const removeMember = async (repoId: number, userId: number) => {
    const repo = await rpc('repo/get', { id: repoId }, adminToken)
    return rpc('team/removeMember', { teamId: repo.body.teamId, userId }, adminToken)
  }

  const subscribeSession = (ws: WebSocket, requestId: string) =>
    ws.send(JSON.stringify({ type: 'subscribe', requestId, sessionId: 1, lastSeq: 0 }))

  const subscribeTask = (ws: WebSocket, requestId: string) =>
    ws.send(JSON.stringify({ type: 'subscribe-task', requestId, taskId: 1, lastEventId: 0 }))

  beforeEach(async () => {
    root = mkdtempSync(join(tmpdir(), 'ws-access-'))
    target = await openTestDatabase('ws_access_control')
    db = target.database
    peers = []
    afterAuthorizeHook = undefined
    const previous = process.env.BEECODEAI_SERVER_BOOTSTRAP_CODE
    process.env.BEECODEAI_SERVER_BOOTSTRAP_CODE = 'TESTCODE'
    try {
      deps = createServerDependencies(db, {
        daemonTransport: createTestDaemonTransport(db),
        publicUrl: 'http://center.test',
        attachmentDir: join(root, 'attachments'),
        daemonTimeoutMs: 200,
      })
    } finally {
      if (previous === undefined) delete process.env.BEECODEAI_SERVER_BOOTSTRAP_CODE
      else process.env.BEECODEAI_SERVER_BOOTSTRAP_CODE = previous
    }
    await deps.humanAuth.initializeBootstrap()
    await provisionInitialOwner(deps.db.orm, Date.now())
    // 本文件自己插固定 id 的电脑/代码库（id=1）：先清掉预创建的两行，避免主键冲突。
    await target.query('DELETE FROM "computers"')
    await target.query('DELETE FROM "repos"')
    server = createServer(toNodeHandler(buildApp({ deps, router: createRouter() }), deps))
    const relay = attachStreamWebSocket(server, deps, {
      afterAuthorize: async (kind, id) => {
        if (afterAuthorizeHook) await afterAuthorizeHook(kind, id)
      },
    })
    closeRelay = relay.close
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const address = server.address()
    if (!address || typeof address === 'string') throw new Error('missing server address')
    base = `http://127.0.0.1:${address.port}`
    const bootstrap = await rpc('auth/bootstrap', {
      bootstrapCode: 'TESTCODE',
      account: 'admin@example.test',
      displayName: 'Admin',
      password: 'password',
    })
    expect(bootstrap.status).toBe(200)
    adminToken = bootstrap.body.token
  })

  afterEach(async () => {
    await closeRelay()
    await new Promise<void>((resolve) => server.close(() => resolve()))
    await Promise.all(
      peers.splice(0).map(
        (peer) =>
          new Promise<void>((r) => {
            // fake daemon 的 SSE 响应不会自行结束；不强制断开时 peer.close() 会一直等这条连接。
            peer.close(() => r())
            peer.closeAllConnections()
          }),
      ),
    )
    await deps.coordinator.stop()
    await target.cleanup()
    rmSync(root, { recursive: true, force: true })
  })

  it('T1/T2/T12 denies non-member subscriptions and re-checks every subscribe', async () => {
    const repoOwner = await seedHuman('repo-owner@example.test', 'Repo Owner', 0x11)
    const deviceOwner = await seedHuman('device-owner@example.test', 'Device Owner', 0x22)
    const outsider = await seedHuman('outsider@example.test', 'Outsider', 0x33)
    await setupWorld(deviceOwner.userId, repoOwner.userId)
    const ws = await connect(outsider.token)
    const got = frames(ws)
    subscribeSession(ws, 's1')
    subscribeTask(ws, 't1')
    await waitFor(
      () => got.filter((frame) => String(frame.type).endsWith('-response')).length === 2,
    )
    expect(got.find((frame) => frame.requestId === 's1')).toMatchObject({
      ok: false,
      error: { code: 'PermissionDenied' },
    })
    expect(got.find((frame) => frame.requestId === 't1')).toMatchObject({
      ok: false,
      error: { code: 'PermissionDenied' },
    })
    subscribeSession(ws, 's2')
    await waitFor(() => got.some((frame) => frame.requestId === 's2'))
    expect(got.find((frame) => frame.requestId === 's2')).toMatchObject({
      ok: false,
      error: { code: 'PermissionDenied' },
    })
    expect(ws.readyState).toBe(WebSocket.OPEN)
    ws.close()
  })

  it('T3 allows a repo member to subscribe to session and task streams', async () => {
    const repoOwner = await seedHuman('repo-owner@example.test', 'Repo Owner', 0x11)
    const deviceOwner = await seedHuman('device-owner@example.test', 'Device Owner', 0x22)
    const member = await seedHuman('member@example.test', 'Member', 0x44)
    await setupWorld(deviceOwner.userId, repoOwner.userId)
    expect((await addMember(1, member.userId)).status).toBe(200)
    const ws = await connect(member.token)
    const got = frames(ws)
    subscribeSession(ws, 's')
    await waitFor(() => got.some((frame) => frame.type === 'subscribe-response'))
    expect(got.find((frame) => frame.type === 'subscribe-response')).toMatchObject({ ok: true })
    subscribeTask(ws, 't')
    await waitFor(() => got.some((frame) => frame.type === 'subscribe-task-response'))
    expect(got.find((frame) => frame.type === 'subscribe-task-response')).toMatchObject({
      ok: true,
    })
    expect((await rpc('comment/create', { taskId: 1, content: 'live' }, member.token)).status).toBe(
      200,
    )
    await waitFor(() =>
      got.some((frame) => frame.type === 'task-event' && frame.event.content === 'live'),
    )
    ws.close()
  })

  it('T4 closes an existing session subscription when the member is removed', async () => {
    const repoOwner = await seedHuman('repo-owner@example.test', 'Repo Owner', 0x11)
    const deviceOwner = await seedHuman('device-owner@example.test', 'Device Owner', 0x22)
    const member = await seedHuman('member@example.test', 'Member', 0x44)
    await setupWorld(deviceOwner.userId, repoOwner.userId)
    await addMember(1, member.userId)
    const ws = await connect(member.token)
    const got = frames(ws)
    subscribeSession(ws, 's')
    await waitFor(() =>
      got.some((frame) => frame.type === 'subscribe-response' && frame.ok === true),
    )
    const closed = waitClose(ws)
    const removed = await removeMember(1, member.userId)
    expect(removed.status).toBe(200)
    expect(await closed).toBe(4003)
  })

  it('T5 closes an existing task subscription when the member is removed', async () => {
    const repoOwner = await seedHuman('repo-owner@example.test', 'Repo Owner', 0x11)
    const deviceOwner = await seedHuman('device-owner@example.test', 'Device Owner', 0x22)
    const member = await seedHuman('member@example.test', 'Member', 0x44)
    await setupWorld(deviceOwner.userId, repoOwner.userId)
    await addMember(1, member.userId)
    const ws = await connect(member.token)
    const got = frames(ws)
    subscribeTask(ws, 't')
    await waitFor(() =>
      got.some((frame) => frame.type === 'subscribe-task-response' && frame.ok === true),
    )
    const closed = waitClose(ws)
    const removed = await removeMember(1, member.userId)
    expect(removed.status).toBe(200)
    expect(await closed).toBe(4003)
  })

  it('T6 closes a superadmin connection on a real downgrade', async () => {
    const repoOwner = await seedHuman('repo-owner@example.test', 'Repo Owner', 0x11)
    const deviceOwner = await seedHuman('device-owner@example.test', 'Device Owner', 0x22)
    const secondAdmin = await seedHuman('second-admin@example.test', 'Second Admin', 0x55)
    await setupWorld(deviceOwner.userId, repoOwner.userId)
    const promote = await rpc(
      'user/setSuperAdmin',
      { id: secondAdmin.userId, isSuperAdmin: true },
      adminToken,
    )
    expect(promote.status).toBe(200)
    const ws = await connect(secondAdmin.token)
    const got = frames(ws)
    subscribeSession(ws, 's')
    await waitFor(() =>
      got.some((frame) => frame.type === 'subscribe-response' && frame.ok === true),
    )
    const closed = waitClose(ws)
    const demote = await rpc(
      'user/setSuperAdmin',
      { id: secondAdmin.userId, isSuperAdmin: false },
      adminToken,
    )
    expect(demote.status).toBe(200)
    expect(await closed).toBe(4003)
    const row = await target.one<{ isSuperAdmin: boolean }>(
      'SELECT "isSuperAdmin" FROM "users" WHERE "id"=$1',
      [secondAdmin.userId],
    )
    expect(row?.isSuperAdmin).toBe(false)
  })

  it('T7 closes the previous owner connection when the repo owner changes', async () => {
    const repoOwner = await seedHuman('repo-owner@example.test', 'Repo Owner', 0x11)
    const deviceOwner = await seedHuman('device-owner@example.test', 'Device Owner', 0x22)
    const newOwner = await seedHuman('new-owner@example.test', 'New Owner', 0x66)
    await setupWorld(deviceOwner.userId, repoOwner.userId)
    const ws = await connect(repoOwner.token)
    const got = frames(ws)
    subscribeSession(ws, 's')
    await waitFor(() =>
      got.some((frame) => frame.type === 'subscribe-response' && frame.ok === true),
    )
    const closed = waitClose(ws)
    const repoBefore = await rpc('repo/get', { id: 1 }, repoOwner.token)
    const updated = await rpc(
      'team/update',
      { id: repoBefore.body.teamId, ownerUserId: newOwner.userId },
      repoOwner.token,
    )
    expect(updated.status).toBe(200)
    expect(await closed).toBe(4003)
  })

  it('T8 does not close existing connections when a member is added', async () => {
    const repoOwner = await seedHuman('repo-owner@example.test', 'Repo Owner', 0x11)
    const deviceOwner = await seedHuman('device-owner@example.test', 'Device Owner', 0x22)
    const outsider = await seedHuman('outsider@example.test', 'Outsider', 0x33)
    await setupWorld(deviceOwner.userId, repoOwner.userId)
    const ws = await connect(outsider.token)
    expect((await addMember(1, outsider.userId)).status).toBe(200)
    await new Promise((resolve) => setTimeout(resolve, 200))
    expect(ws.readyState).toBe(WebSocket.OPEN)
    ws.close()
  })

  it('T9 does not close the owner connection on owner self-exit', async () => {
    const repoOwner = await seedHuman('repo-owner@example.test', 'Repo Owner', 0x11)
    const deviceOwner = await seedHuman('device-owner@example.test', 'Device Owner', 0x22)
    await setupWorld(deviceOwner.userId, repoOwner.userId)
    const ws = await connect(repoOwner.token)
    const repoBefore = await rpc('repo/get', { id: 1 }, repoOwner.token)
    const removed = await rpc(
      'team/removeMember',
      { teamId: repoBefore.body.teamId, userId: repoOwner.userId },
      repoOwner.token,
    )
    expect(removed.status).toBe(400)
    expect(removed.body.code).toBe('InvalidParams')
    await new Promise((resolve) => setTimeout(resolve, 200))
    expect(ws.readyState).toBe(WebSocket.OPEN)
    const team = await target.one<{ ownerUserId: number }>(
      'SELECT "ownerUserId" FROM "teams" WHERE "id"=$1',
      [repoBefore.body.teamId],
    )
    expect(Number(team?.ownerUserId)).toBe(repoOwner.userId)
    ws.close()
  })

  it('T10 does not close connections on a no-op superadmin change', async () => {
    const plain = await seedHuman('plain@example.test', 'Plain', 0x77)
    const ws = await connect(plain.token)
    const changed = await rpc(
      'user/setSuperAdmin',
      { id: plain.userId, isSuperAdmin: false },
      adminToken,
    )
    expect(changed.status).toBe(200)
    await new Promise((resolve) => setTimeout(resolve, 200))
    expect(ws.readyState).toBe(WebSocket.OPEN)
    ws.close()
  })

  it('T11 keeps the computer-owner session exemption after removal but revokes task access', async () => {
    const repoOwner = await seedHuman('repo-owner@example.test', 'Repo Owner', 0x11)
    const deviceOwner = await seedHuman('device-owner@example.test', 'Device Owner', 0x22)
    await setupWorld(deviceOwner.userId, repoOwner.userId)
    await addMember(1, deviceOwner.userId)
    const first = await connect(deviceOwner.token)
    const firstFrames = frames(first)
    subscribeSession(first, 's')
    await waitFor(() =>
      firstFrames.some((frame) => frame.type === 'subscribe-response' && frame.ok === true),
    )
    const closed = waitClose(first)
    const removed = await removeMember(1, deviceOwner.userId)
    expect(removed.status).toBe(200)
    expect(await closed).toBe(4003)
    const second = await connect(deviceOwner.token)
    const secondFrames = frames(second)
    subscribeSession(second, 's2')
    await waitFor(() => secondFrames.some((frame) => frame.requestId === 's2'))
    expect(secondFrames.find((frame) => frame.requestId === 's2')).toMatchObject({ ok: true })
    subscribeTask(second, 't2')
    await waitFor(() => secondFrames.some((frame) => frame.requestId === 't2'))
    expect(secondFrames.find((frame) => frame.requestId === 't2')).toMatchObject({
      ok: false,
      error: { code: 'PermissionDenied' },
    })
    second.close()
  })

  it('T13 AccessChanges notifies only for non-empty sets and unsubscribes', () => {
    const changes = new AccessChanges()
    const seen: number[][] = []
    const unsubscribe = changes.subscribe((ids) => seen.push([...ids]))
    changes.publish([])
    expect(seen).toEqual([])
    changes.publish([7, 8])
    expect(seen).toEqual([[7, 8]])
    unsubscribe()
    changes.publish([9])
    expect(seen).toEqual([[7, 8]])
  })

  it('T14 does not start a session relay when access is revoked after authorization', async () => {
    const repoOwner = await seedHuman('repo-owner@example.test', 'Repo Owner', 0x11)
    const deviceOwner = await seedHuman('device-owner@example.test', 'Device Owner', 0x22)
    const member = await seedHuman('member@example.test', 'Member', 0x44)
    await setupWorld(deviceOwner.userId, repoOwner.userId)
    await addMember(1, member.userId)
    const ws = await connect(member.token)
    const got = frames(ws)
    let entered!: () => void
    const reached = new Promise<void>((resolve) => {
      entered = resolve
    })
    let release!: () => void
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    afterAuthorizeHook = async (kind) => {
      if (kind !== 'session') return
      entered()
      await gate
    }
    subscribeSession(ws, 'race')
    await reached
    const closed = waitClose(ws)
    const removed = await removeMember(1, member.userId)
    expect(removed.status).toBe(200)
    release()
    expect(await closed).toBe(4003)
    await new Promise((resolve) => setTimeout(resolve, 150))
    expect(got.some((frame) => frame.type === 'subscribe-response')).toBe(false)
    expect(got.some((frame) => frame.type === 'session-event')).toBe(false)
  })

  it('T15 does not register a task listener when access is revoked after authorization', async () => {
    const repoOwner = await seedHuman('repo-owner@example.test', 'Repo Owner', 0x11)
    const deviceOwner = await seedHuman('device-owner@example.test', 'Device Owner', 0x22)
    const member = await seedHuman('member@example.test', 'Member', 0x44)
    await setupWorld(deviceOwner.userId, repoOwner.userId)
    await addMember(1, member.userId)
    const ws = await connect(member.token)
    const got = frames(ws)
    let subscribeCalls = 0
    const originalSubscribe = deps.taskEvents.subscribe
    deps.taskEvents.subscribe = (taskId, listener) => {
      subscribeCalls += 1
      return originalSubscribe.call(deps.taskEvents, taskId, listener)
    }
    let entered!: () => void
    const reached = new Promise<void>((resolve) => {
      entered = resolve
    })
    let release!: () => void
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    afterAuthorizeHook = async (kind) => {
      if (kind !== 'task') return
      entered()
      await gate
    }
    subscribeTask(ws, 'race')
    await reached
    const closed = waitClose(ws)
    const removed = await removeMember(1, member.userId)
    expect(removed.status).toBe(200)
    release()
    expect(await closed).toBe(4003)
    await new Promise((resolve) => setTimeout(resolve, 150))
    expect(subscribeCalls).toBe(0)
    expect(got.some((frame) => frame.type === 'subscribe-task-response')).toBe(false)
  })

  it('T16 cancels a stale task subscription when a re-subscribe is denied', async () => {
    const repoOwner = await seedHuman('repo-owner@example.test', 'Repo Owner', 0x11)
    const deviceOwner = await seedHuman('device-owner@example.test', 'Device Owner', 0x22)
    const member = await seedHuman('member@example.test', 'Member', 0x44)
    await setupWorld(deviceOwner.userId, repoOwner.userId)
    await addMember(1, member.userId)
    const ws = await connect(member.token)
    const got = frames(ws)
    subscribeTask(ws, 'first')
    await waitFor(() => got.some((frame) => frame.requestId === 'first' && frame.ok === true))
    // Simulate an uncovered revocation path (residual: task/update): delete the member row
    // without publish or close, then re-subscribe. The stale listener must be torn down.
    await target.query(
      'DELETE FROM "teamMembers" WHERE "teamId"=(SELECT "teamId" FROM "repos" WHERE "id"=1) AND "userId"=$1',
      [member.userId],
    )
    // 直接删行是 out-of-band 撤销；可见集缓存 TTL 1s，等它失效后再复订阅。
    await new Promise((resolve) => setTimeout(resolve, 1100))
    subscribeTask(ws, 'second')
    await waitFor(() => got.some((frame) => frame.requestId === 'second'))
    expect(got.find((frame) => frame.requestId === 'second')).toMatchObject({
      ok: false,
      error: { code: 'PermissionDenied' },
    })
    expect(ws.readyState).toBe(WebSocket.OPEN)
    const commented = await rpc('comment/create', { taskId: 1, content: 'after' }, adminToken)
    expect(commented.status).toBe(200)
    await new Promise((resolve) => setTimeout(resolve, 250))
    expect(got.some((frame) => frame.type === 'task-event')).toBe(false)
    ws.close()
  })
})
