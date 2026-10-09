import { createHash, createHmac } from 'node:crypto'
import { mkdtempSync, readdirSync, rmSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { WebSocket } from 'ws'
import { buildApp } from '../../src/app-builder.js'
import type { ServerDatabase } from '../../src/db/database.js'
import { createServerDependencies, type ServerDependencies } from '../../src/dependencies.js'
import { toNodeHandler } from '../../src/http-bridge.js'
import type { HumanFileSigner } from '../../src/human-file-access.js'
import { projectHumanEvents, projectHumanRpcResult } from '../../src/human-projection.js'
import { createRouter } from '../../src/router-setup.js'
import { attachStreamWebSocket } from '../../src/ws-stream.js'
import { createTestDaemonTransport, setTestDaemonEndpoint } from '../fixtures/daemon-transport.js'
import { type OpenTestDatabase, openTestDatabase } from '../fixtures/postgres.js'
import { encryptSeededSecrets } from '../fixtures/secrets.js'

type RpcResponse = { response: Response; body: Record<string, any> }

describe('Human transport authentication and projections', () => {
  let target: OpenTestDatabase
  let db: ServerDatabase
  let deps: ServerDependencies
  let server: Server
  let base: string
  let root: string
  let closeWebSocket: () => Promise<void>
  let revocationBarrierSize: () => number
  let ownerToken: string
  let projectResultHook: typeof projectHumanRpcResult
  let projectEventsHook: typeof projectHumanEvents
  const peers: Server[] = []
  const extraDeps: ServerDependencies[] = []

  async function rpc(
    method: string,
    body: unknown = {},
    options: {
      token?: string
      authorization?: string
      callerSessionId?: number | string
    } = {},
  ): Promise<RpcResponse> {
    const headers: Record<string, string> = {
      'content-type': 'application/json',
    }
    if (options.token) headers.authorization = `Bearer ${options.token}`
    if (options.authorization) headers.authorization = options.authorization
    if (options.callerSessionId !== undefined)
      headers['x-beecodeai-caller-session-id'] = String(options.callerSessionId)
    const response = await fetch(`${base}/api/${method}`, {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
    })
    return { response, body: (await response.json()) as Record<string, any> }
  }

  beforeEach(async () => {
    root = mkdtempSync(join(tmpdir(), 'human-transport-'))
    target = await openTestDatabase('human_transport')
    db = target.database
    const previous = process.env.BEECODEAI_SERVER_BOOTSTRAP_CODE
    process.env.BEECODEAI_SERVER_BOOTSTRAP_CODE = 'TESTCODE'
    try {
      deps = createServerDependencies(db, {
        daemonTransport: createTestDaemonTransport(db),
        publicUrl: 'http://center.test',
        attachmentDir: join(root, 'attachments'),
      })
    } finally {
      if (previous === undefined) delete process.env.BEECODEAI_SERVER_BOOTSTRAP_CODE
      else process.env.BEECODEAI_SERVER_BOOTSTRAP_CODE = previous
    }
    await deps.humanAuth.initializeBootstrap()
    projectResultHook = projectHumanRpcResult
    projectEventsHook = projectHumanEvents
    server = createServer(
      toNodeHandler(
        buildApp({
          deps,
          router: createRouter(),
          projectHumanResult: (...args) => projectResultHook(...args),
        }),
        deps,
      ),
    )
    const relay = attachStreamWebSocket(server, deps, {
      projectEvents: (...args) => projectEventsHook(...args),
    })
    closeWebSocket = relay.close
    revocationBarrierSize = relay.revocationBarrierSize
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const address = server.address()
    if (!address || typeof address === 'string') throw new Error('missing server address')
    base = `http://127.0.0.1:${address.port}`
    const bootstrap = await rpc('auth/bootstrap', {
      bootstrapCode: 'TESTCODE',
      email: 'owner@example.test',
      displayName: 'Owner',
      password: 'password',
    })
    expect(bootstrap.response.status).toBe(200)
    ownerToken = bootstrap.body.token
  })

  afterEach(async () => {
    await closeWebSocket()
    await new Promise<void>((resolve) => server.close(() => resolve()))
    await Promise.all(
      peers.splice(0).map((peer) => new Promise<void>((r) => peer.close(() => r()))),
    )
    await Promise.all(extraDeps.splice(0).map((value) => value.coordinator.stop()))
    await deps.coordinator.stop()
    await target.cleanup()
    rmSync(root, { recursive: true, force: true })
  })

  async function seedHuman(email: string, displayName: string, byte: number) {
    const token = Buffer.alloc(32, byte).toString('base64url')
    const tokenHash = createHash('sha256').update(token, 'utf8').digest()
    const now = Date.now()
    const user = await target.one<{ id: number }>(
      `INSERT INTO "users" ("email","displayName","status","passwordHash","createdAt","updatedAt")
       VALUES ($1,$2,'active','test-only',$3,$3) RETURNING "id"`,
      [email, displayName, now],
    )
    const authSession = await target.one<{ id: number }>(
      `INSERT INTO "authSessions" ("userId","tokenHash","createdAt") VALUES ($1,$2,$3) RETURNING "id"`,
      [user?.id, tokenHash, now],
    )
    if (!user || !authSession) throw new Error('failed to seed Human session')
    return { token, userId: user.id, authSessionId: authSession.id }
  }

  const connect = (token: string, protocols?: string[]) =>
    new Promise<WebSocket>((resolve, reject) => {
      const ws = new WebSocket(
        `${base.replace('http:', 'ws:')}/api/ws/stream`,
        protocols ?? ['beecodeai.session', `beecodeai.token.${token}`],
      )
      ws.once('open', () => resolve(ws))
      ws.once('error', reject)
    })

  async function waitFor(check: () => boolean, timeoutMs = 1_000) {
    const deadline = Date.now() + timeoutMs
    while (!check()) {
      if (Date.now() >= deadline) throw new Error('condition timeout')
      await new Promise((resolve) => setTimeout(resolve, 5))
    }
  }

  it('separates Human and Computer schemes without authentication fallback', async () => {
    expect((await rpc('server/health')).response.status).toBe(200)
    expect((await rpc('task/list')).body.code).toBe('AuthenticationRequired')

    const human = await rpc('task/list', {}, { token: ownerToken })
    expect(human.response.status).toBe(200)
    expect(human.response.headers.get('cache-control')).toBe('private, no-store')

    const humanWithCaller = await rpc('task/list', {}, { token: ownerToken, callerSessionId: 999 })
    expect(humanWithCaller.response.status).toBe(200)

    const computerToken = `91.${Buffer.alloc(32, 0x91).toString('base64url')}`
    await target.client.query(
      `INSERT INTO "computers" ("id","ownerUserId","name","computerToken","createdAt","updatedAt")
       VALUES (91,1,'Computer auth',$1,1,1)`,
      [computerToken],
    )
    await encryptSeededSecrets(target.database.orm)
    const missingCaller = await rpc('task/list', {}, { authorization: `Computer ${computerToken}` })
    expect(missingCaller.response.status).toBe(401)
    expect(missingCaller.body.code).toBe('CallerSessionMissing')

    const invalidComputer = await rpc(
      'task/list',
      {},
      {
        authorization: `Computer 92.${Buffer.alloc(32, 0x92).toString('base64url')}`,
        callerSessionId: 1,
      },
    )
    expect(invalidComputer.response.status).toBe(401)
    expect(invalidComputer.body.code).toBe('ComputerTokenInvalid')

    const computerOnHumanRoute = await rpc(
      'search/status',
      {},
      {
        authorization: `Computer ${computerToken}`,
      },
    )
    expect(computerOnHumanRoute.response.status).toBe(401)
    expect(computerOnHumanRoute.body.code).toBe('CredentialAudienceMismatch')

    const daemonUnknown = await rpc('daemon/not-real')
    expect(daemonUnknown.response.status).toBe(404)
    expect(daemonUnknown.body.code).toBe('MethodNotFound')
  })

  it('rejects unauthenticated multipart before creating a temporary file', async () => {
    const form = new FormData()
    form.set('file', new Blob(['secret']), 'secret.txt')
    const response = await fetch(`${base}/api/attachment/upload`, {
      method: 'POST',
      body: form,
    })
    expect(response.status).toBe(401)
    expect(readdirSync(join(root, 'attachments'))).toEqual([])
  })

  it('binds file access to one active Session and canonical ref', async () => {
    const form = new FormData()
    form.set('file', new Blob(['hello']), '报告.txt')
    const upload = await fetch(`${base}/api/attachment/upload`, {
      method: 'POST',
      headers: { authorization: `Bearer ${ownerToken}` },
      body: form,
    })
    expect(upload.status).toBe(200)
    const attachment = (await upload.json()) as { attachmentRef: string }
    const created = await rpc(
      'file/createAccessUrl',
      { ref: attachment.attachmentRef },
      { token: ownerToken },
    )
    expect(created.response.status).toBe(200)
    expect(created.body.accessPath).toMatch(
      /^\/api\/attachment\/.+\?accessToken=[1-9]\d*\.[A-Za-z0-9_-]{43}$/,
    )
    const canonicalRef = attachment.attachmentRef
    const authSessionId = Number(created.body.accessPath.match(/accessToken=(\d+)\./)?.[1])
    const tokenHash = createHash('sha256').update(ownerToken, 'utf8').digest()
    const stored = await target.one<{ tokenHash: Buffer }>(
      `SELECT "tokenHash" FROM "authSessions" WHERE "id"=$1`,
      [authSessionId],
    )
    expect(stored?.tokenHash).toEqual(tokenHash)
    expect(new URL(`${base}${created.body.accessPath}`).searchParams.get('accessToken')).toBe(
      `${authSessionId}.${createHmac('sha256', tokenHash).update(canonicalRef).digest('base64url')}`,
    )

    const restartedDeps = createServerDependencies(db, {
      daemonTransport: createTestDaemonTransport(db),
      publicUrl: 'http://center.test',
      attachmentDir: join(root, 'attachments'),
    })
    extraDeps.push(restartedDeps)
    const restarted = createServer(
      toNodeHandler(buildApp({ deps: restartedDeps, router: createRouter() }), restartedDeps),
    )
    peers.push(restarted)
    await new Promise<void>((resolve) => restarted.listen(0, '127.0.0.1', resolve))
    const restartedAddress = restarted.address()
    if (!restartedAddress || typeof restartedAddress === 'string')
      throw new Error('missing restarted server address')
    expect(
      (await fetch(`http://127.0.0.1:${restartedAddress.port}${created.body.accessPath}`)).status,
    ).toBe(200)

    expect((await fetch(`${base}${created.body.accessPath}`)).status).toBe(200)
    const named = await fetch(
      `${base}${created.body.accessPath}&name=${encodeURIComponent('新名.txt')}`,
    )
    expect(named.headers.get('cache-control')).toBe('private, no-store')
    expect(named.headers.get('referrer-policy')).toBe('no-referrer')
    expect(named.headers.get('content-disposition')).toContain('%E6%96%B0%E5%90%8D.txt')
    expect(await named.text()).toBe('hello')

    const token = new URL(`${base}${created.body.accessPath}`).searchParams.get('accessToken')
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined)
    const wrongPath = created.body.accessPath.replace(/\.txt\?/, '.bin?')
    const wrongRef = await fetch(`${base}${wrongPath}`)
    expect(wrongRef.status).toBe(401)
    expect(wrongRef.headers.get('cache-control')).toBe('private, no-store')
    expect(wrongRef.headers.get('referrer-policy')).toBe('no-referrer')
    const emitted = log.mock.calls.flat().join('\n')
    expect(emitted).not.toContain(token ?? '')
    expect(emitted).not.toContain('accessToken')
    log.mockRestore()
    expect(
      (
        await fetch(
          `${base}${created.body.accessPath}&accessToken=${encodeURIComponent(token ?? '')}`,
        )
      ).status,
    ).toBe(401)
    expect(
      (
        await fetch(`${base}${created.body.accessPath.split('?')[0]}`, {
          headers: { authorization: `Bearer ${ownerToken}` },
        })
      ).status,
    ).toBe(401)

    for (const malformed of [
      '',
      `${authSessionId}`,
      `${authSessionId}.x.y`,
      `0.${'A'.repeat(43)}`,
      `01.${'A'.repeat(43)}`,
      `9007199254740992.${'A'.repeat(43)}`,
      `${authSessionId}.${'A'.repeat(42)}`,
      `${authSessionId}.${'A'.repeat(44)}`,
      `${authSessionId}.${'!'.repeat(43)}`,
    ]) {
      const response = await fetch(
        `${base}${created.body.accessPath.split('?')[0]}?accessToken=${encodeURIComponent(malformed)}`,
      )
      expect(response.status).toBe(401)
      expect(response.headers.get('cache-control')).toBe('private, no-store')
      expect(response.headers.get('referrer-policy')).toBe('no-referrer')
    }

    await rpc(
      'auth/changePassword',
      { currentPassword: 'password', newPassword: 'new-password' },
      { token: ownerToken },
    )
    expect((await fetch(`${base}${created.body.accessPath}`)).status).toBe(200)

    await rpc('auth/logout', {}, { token: ownerToken })
    expect((await fetch(`${base}${created.body.accessPath}`)).status).toBe(401)
  })

  it('serves Workfiles through the same ref-bound token without cross-resource reuse', async () => {
    const peer = createServer((_req, response) => {
      response.writeHead(200, {
        'content-type': 'text/plain',
        'content-length': '8',
      })
      response.end('workfile')
    })
    peers.push(peer)
    await new Promise<void>((resolve) => peer.listen(0, '127.0.0.1', resolve))
    const address = peer.address()
    if (!address || typeof address === 'string') throw new Error('missing daemon address')
    const computerToken = `91.${Buffer.alloc(32, 0x93).toString('base64url')}`
    await target.client.query(
      `INSERT INTO "computers" ("id","ownerUserId","name","computerToken","createdAt","updatedAt")
       VALUES (91,1,'Workfile computer',$1,1,1)`,
      [computerToken],
    )
    setTestDaemonEndpoint(91, `http://127.0.0.1:${address.port}`)
    await encryptSeededSecrets(target.database.orm)
    await target.client.query(
      `INSERT INTO "workfiles" ("id","computerId","sourceTaskId","sourceAgentId","canonicalPath","filename","extension","createdAt")
       VALUES (92,91,1,1,'/runtime/report.md','report.md','md',1)`,
    )
    const workfileRef = 'mention://workfile/91/92.md'
    const workfile = await rpc('file/createAccessUrl', { ref: workfileRef }, { token: ownerToken })
    expect(workfile.response.status).toBe(200)
    const read = await fetch(`${base}${workfile.body.accessPath}&name=renamed.md&download=1`)
    expect(read.status).toBe(200)
    expect(read.headers.get('cache-control')).toBe('private, no-store')
    expect(read.headers.get('content-disposition')).toContain('attachment')
    expect(read.headers.get('referrer-policy')).toBe('no-referrer')
    expect(await read.text()).toBe('workfile')

    const form = new FormData()
    form.set('file', new Blob(['attachment']), 'attachment.txt')
    const upload = await fetch(`${base}/api/attachment/upload`, {
      method: 'POST',
      headers: { authorization: `Bearer ${ownerToken}` },
      body: form,
    })
    const attachment = (await upload.json()) as { attachmentRef: string }
    const attachmentAccess = await rpc(
      'file/createAccessUrl',
      { ref: attachment.attachmentRef },
      { token: ownerToken },
    )
    const workToken = new URL(`${base}${workfile.body.accessPath}`).searchParams.get('accessToken')
    const attachmentToken = new URL(`${base}${attachmentAccess.body.accessPath}`).searchParams.get(
      'accessToken',
    )
    expect(
      (
        await fetch(
          `${base}${attachmentAccess.body.accessPath.split('?')[0]}?accessToken=${workToken}`,
        )
      ).status,
    ).toBe(401)
    const crossRead = await fetch(
      `${base}${workfile.body.accessPath.split('?')[0]}?accessToken=${attachmentToken}`,
    )
    expect(crossRead.status).toBe(401)
    expect(crossRead.headers.get('cache-control')).toBe('private, no-store')
    expect(crossRead.headers.get('referrer-policy')).toBe('no-referrer')
  })

  it('writes Human userId and projects author names plus per-Session file paths', async () => {
    const form = new FormData()
    form.set('file', new Blob(['body']), 'body.txt')
    const upload = await fetch(`${base}/api/attachment/upload`, {
      method: 'POST',
      headers: { authorization: `Bearer ${ownerToken}` },
      body: form,
    })
    const attachment = (await upload.json()) as { attachmentRef: string }
    const repo = await rpc(
      'repo/create',
      { name: 'R', repoType: 'git', gitUrl: 'git@example.test:r.git' },
      { token: ownerToken },
    )
    const task = await rpc(
      'task/create',
      {
        repoId: repo.body.id,
        title: 'T',
        description: `[file](${attachment.attachmentRef}) ![duplicate](${attachment.attachmentRef}) [ordinary](mention://workfile/not-canonical)`,
      },
      { token: ownerToken },
    )
    expect(Object.keys(task.body.fileAccessPaths)).toEqual([attachment.attachmentRef])
    expect(
      Object.keys(
        (await rpc('task/get', { id: task.body.id }, { token: ownerToken })).body.fileAccessPaths,
      ),
    ).toEqual([attachment.attachmentRef])
    const updated = await rpc(
      'task/update',
      {
        id: task.body.id,
        description: `![updated](${attachment.attachmentRef})`,
      },
      { token: ownerToken },
    )
    expect(Object.keys(updated.body.fileAccessPaths)).toEqual([attachment.attachmentRef])
    const comment = await rpc(
      'comment/create',
      {
        taskId: task.body.id,
        content: `![file](${attachment.attachmentRef}) [ordinary](mention://workfile/not-canonical)`,
      },
      { token: ownerToken },
    )
    expect(comment.body).toMatchObject({
      authorType: 'user',
      authorDisplayName: 'Owner',
    })
    expect(comment.body.authorId).toBeGreaterThan(0)
    expect(Object.keys(comment.body.fileAccessPaths)).toEqual([attachment.attachmentRef])
    const listed = await rpc('task/getEvents', { taskId: task.body.id }, { token: ownerToken })
    expect(
      listed.body.items.find((event: Record<string, unknown>) => event.id === comment.body.id),
    ).toMatchObject({
      authorDisplayName: 'Owner',
      fileAccessPaths: comment.body.fileAccessPaths,
    })

    const second = await rpc('auth/login', {
      email: 'owner@example.test',
      password: 'password',
    })
    const events = await rpc(
      'task/getEvents',
      { taskId: task.body.id },
      { token: second.body.token },
    )
    const projectedComment = events.body.items.find(
      (event: Record<string, unknown>) => event.type === 'comment',
    )
    expect(projectedComment.authorDisplayName).toBe('Owner')
    expect(projectedComment.fileAccessPaths[attachment.attachmentRef]).not.toBe(
      comment.body.fileAccessPaths[attachment.attachmentRef],
    )
    expect(events.response.headers.get('cache-control')).toBe('private, no-store')
  })

  it('keeps non-canonical file-like Markdown URLs as ordinary Human content', async () => {
    const invalidWorkfile = 'mention://workfile/not-a-canonical-ref'
    const invalidAttachment = 'mention://attachment/not-a-canonical-ref'
    const repo = await rpc(
      'repo/create',
      {
        name: 'Ordinary links',
        repoType: 'git',
        gitUrl: 'git@example.test:ordinary-links.git',
      },
      { token: ownerToken },
    )
    const explicit = await rpc(
      'file/createAccessUrl',
      { ref: invalidWorkfile },
      { token: ownerToken },
    )
    expect(explicit.response.status).toBe(400)
    expect(explicit.body.code).toBe('InvalidParams')
    const task = await rpc(
      'task/create',
      {
        repoId: repo.body.id,
        title: 'Ordinary links',
        description: `![ordinary image](${invalidWorkfile})`,
      },
      { token: ownerToken },
    )
    expect(task.response.status).toBe(200)
    expect(task.body.fileAccessPaths).toEqual({})
    expect((await rpc('task/get', { id: task.body.id }, { token: ownerToken })).body).toMatchObject(
      {
        description: `![ordinary image](${invalidWorkfile})`,
        fileAccessPaths: {},
      },
    )

    const updated = await rpc(
      'task/update',
      { id: task.body.id, description: `[ordinary link](${invalidWorkfile})` },
      { token: ownerToken },
    )
    expect(updated.response.status).toBe(200)
    expect(updated.body.fileAccessPaths).toEqual({})
    expect((await rpc('task/get', { id: task.body.id }, { token: ownerToken })).body).toMatchObject(
      {
        description: `[ordinary link](${invalidWorkfile})`,
        fileAccessPaths: {},
      },
    )

    const historicalContent = `[historical link](${invalidAttachment})`
    await target.client.query(
      `INSERT INTO "taskEvents" ("taskId","type","authorId","authorType","authorTaskId","createdAt","content")
       VALUES ($1,'comment',NULL,'user',NULL,$2,$3)`,
      [task.body.id, Date.now(), historicalContent],
    )

    const ws = await connect(ownerToken)
    const frames: Record<string, any>[] = []
    ws.on('message', (value) => frames.push(JSON.parse(String(value))))
    ws.send(
      JSON.stringify({
        type: 'subscribe-task',
        requestId: 'ordinary-links',
        taskId: task.body.id,
        lastEventId: updated.body.lastEventId,
      }),
    )
    await waitFor(() => frames.some((frame) => frame.type === 'subscribe-task-response'))
    expect(
      frames.find(
        (frame) => frame.type === 'task-event' && frame.event.content === historicalContent,
      )?.event.fileAccessPaths,
    ).toEqual({})

    const content = `[ordinary link](${invalidWorkfile})`
    const comment = await rpc(
      'comment/create',
      { taskId: task.body.id, content },
      { token: ownerToken },
    )
    expect(comment.response.status).toBe(200)
    expect(comment.body).toMatchObject({ content, fileAccessPaths: {} })
    const events = await rpc('task/getEvents', { taskId: task.body.id }, { token: ownerToken })
    expect(
      events.body.items.find((event: Record<string, unknown>) => event.content === content),
    ).toMatchObject({
      content,
      fileAccessPaths: {},
    })
    expect(
      events.body.items.find(
        (event: Record<string, unknown>) => event.content === historicalContent,
      ),
    ).toMatchObject({ content: historicalContent, fileAccessPaths: {} })
    await waitFor(() =>
      frames.some(
        (frame) =>
          frame.type === 'task-event' &&
          frame.event.content === content &&
          Object.keys(frame.event.fileAccessPaths).length === 0,
      ),
    )
    ws.close()
  })

  it('keeps disabled Human names and legacy null Human authors in history', async () => {
    const repo = await rpc(
      'repo/create',
      {
        name: 'History',
        repoType: 'git',
        gitUrl: 'git@example.test:history.git',
      },
      { token: ownerToken },
    )
    const task = await rpc(
      'task/create',
      { repoId: repo.body.id, title: 'History' },
      { token: ownerToken },
    )
    const comment = await rpc(
      'comment/create',
      { taskId: task.body.id, content: 'owned' },
      { token: ownerToken },
    )
    await target.client.query(
      `INSERT INTO "taskEvents" ("taskId","type","authorId","authorType","authorTaskId","createdAt","content")
       VALUES ($1,'comment',NULL,'user',NULL,$2,'legacy')`,
      [task.body.id, Date.now() + 1],
    )
    const reader = await seedHuman('reader@example.test', 'Reader', 7)
    const addedReader = await rpc(
      'repo/addMember',
      { repoId: repo.body.id, userId: reader.userId },
      { token: ownerToken },
    )
    expect(addedReader.response.status, JSON.stringify(addedReader.body)).toBe(200)
    await target.client.query(`UPDATE "users" SET "status"='disabled' WHERE "id"=$1`, [
      comment.body.authorId,
    ])
    const events = await rpc('task/getEvents', { taskId: task.body.id }, { token: reader.token })
    const owned = events.body.items.find(
      (event: Record<string, unknown>) => event.content === 'owned',
    )
    const legacy = events.body.items.find(
      (event: Record<string, unknown>) => event.content === 'legacy',
    )
    expect(owned).toMatchObject({
      authorType: 'user',
      authorId: comment.body.authorId,
      authorDisplayName: 'Owner',
    })
    expect(legacy).toMatchObject({
      authorType: 'user',
      authorId: null,
      authorDisplayName: null,
    })
  })

  it('authenticates WS before upgrade, selects only the constant protocol, and closes revoked Sessions', async () => {
    const second = await rpc('auth/login', {
      email: 'owner@example.test',
      password: 'password',
    })
    const firstWs = await connect(ownerToken)
    const secondWs = await connect(second.body.token)
    expect(firstWs.protocol).toBe('beecodeai.session')
    expect(secondWs.protocol).toBe('beecodeai.session')

    const closed = new Promise<void>((resolve) => firstWs.once('close', () => resolve()))
    await rpc('auth/logout', {}, { token: ownerToken })
    await closed
    expect(secondWs.readyState).toBe(WebSocket.OPEN)

    await rpc(
      'auth/changePassword',
      { currentPassword: 'password', newPassword: 'new-password' },
      { token: second.body.token },
    )
    expect(secondWs.readyState).toBe(WebSocket.OPEN)
    secondWs.close()
  })

  it.each(['logout', 'revoke', 'disable', 'reset'] as const)(
    'closes WS and invalidates file URLs after %s revokes a Session',
    async (action) => {
      const member = await seedHuman(`${action}@example.test`, action, action.length)
      const ws = await connect(member.token)
      // 需要一个真实存在的附件：file/createAccessUrl 现在会先判资源存在与归属。
      const form = new FormData()
      form.set('file', new Blob([action]), `${action}.txt`)
      const uploaded = await fetch(`${base}/api/attachment/upload`, {
        method: 'POST',
        headers: { authorization: `Bearer ${member.token}` },
        body: form,
      })
      const attachment = (await uploaded.json()) as { attachmentRef: string }
      const access = await rpc(
        'file/createAccessUrl',
        { ref: attachment.attachmentRef },
        {
          token: member.token,
        },
      )
      expect(access.response.status).toBe(200)
      const closed = new Promise<void>((resolve) => ws.once('close', () => resolve()))
      if (action === 'logout') await rpc('auth/logout', {}, { token: member.token })
      else if (action === 'revoke')
        await rpc('user/revokeSessions', { userId: member.userId }, { token: ownerToken })
      else if (action === 'disable')
        await rpc('user/disable', { id: member.userId, disabled: true }, { token: ownerToken })
      else {
        const owner = await deps.humanAuth.authenticateHumanToken(ownerToken)
        const reset = await deps.humanAuth.createPasswordReset(member.userId, owner.userId)
        await rpc('auth/completePasswordReset', {
          email: `${action}@example.test`,
          resetCode: reset.resetCode,
          password: 'replacement password',
        })
      }
      await closed
      expect((await fetch(`${base}${access.body.accessPath}`)).status).toBe(401)
    },
  )

  it('projects one live event independently for each Human WS connection', async () => {
    const form = new FormData()
    form.set('file', new Blob(['shared']), 'shared.txt')
    const upload = await fetch(`${base}/api/attachment/upload`, {
      method: 'POST',
      headers: { authorization: `Bearer ${ownerToken}` },
      body: form,
    })
    const attachment = (await upload.json()) as { attachmentRef: string }
    const repo = await rpc(
      'repo/create',
      {
        name: 'WS projection',
        repoType: 'git',
        gitUrl: 'git@example.test:ws-projection.git',
      },
      { token: ownerToken },
    )
    const task = await rpc(
      'task/create',
      { repoId: repo.body.id, title: 'WS projection' },
      { token: ownerToken },
    )
    const second = await rpc('auth/login', {
      email: 'owner@example.test',
      password: 'password',
    })
    const sockets = [await connect(ownerToken), await connect(second.body.token)]
    const received = sockets.map(() => [] as Record<string, any>[])
    sockets.forEach((ws, index) => {
      ws.on('message', (value) => {
        received[index]?.push(JSON.parse(String(value)))
      })
    })
    sockets.forEach((ws, index) => {
      ws.send(
        JSON.stringify({
          type: 'subscribe-task',
          requestId: `projection-${index}`,
          taskId: task.body.id,
          lastEventId: task.body.lastEventId,
        }),
      )
    })
    await waitFor(() =>
      received.every((frames) => frames.some((frame) => frame.type === 'subscribe-task-response')),
    )
    let sourceEvent: Record<string, unknown> | undefined
    const cancel = deps.taskEvents.subscribe(task.body.id, (event) => {
      if (event.content === `[shared](${attachment.attachmentRef})`) sourceEvent = event
    })
    await rpc(
      'comment/create',
      {
        taskId: task.body.id,
        content: `[shared](${attachment.attachmentRef})`,
      },
      { token: ownerToken },
    )
    await waitFor(() =>
      received.every((frames) => frames.some((frame) => frame.type === 'task-event')),
    )
    const paths = received.map(
      (frames) =>
        frames.find((frame) => frame.type === 'task-event')?.event.fileAccessPaths[
          attachment.attachmentRef
        ],
    )
    expect(paths[0]).not.toBe(paths[1])
    expect(sourceEvent).not.toHaveProperty('fileAccessPaths')
    cancel()
    sockets.forEach((ws) => {
      ws.close()
    })
  })

  it('rejects invalid WS protocols before OPEN and never returns the token protocol', async () => {
    await expect(connect(ownerToken, ['beecodeai.session'])).rejects.toThrow()
    await expect(
      connect(ownerToken, [
        'beecodeai.session',
        `beecodeai.token.${ownerToken}`,
        'beecodeai.extra',
      ]),
    ).rejects.toThrow()
    await expect(
      connect('A'.repeat(43), ['beecodeai.session', `beecodeai.token.${'A'.repeat(43)}`]),
    ).rejects.toThrow()

    const ws = await connect(ownerToken)
    expect(ws.protocol).toBe('beecodeai.session')
    expect(ws.url).not.toContain(ownerToken)
    const frame = new Promise<string>((resolve) =>
      ws.once('message', (value) => resolve(String(value))),
    )
    ws.send(JSON.stringify({ type: 'ping' }))
    expect(await frame).toBe('{"type":"pong"}')
    expect(await frame).not.toContain(ownerToken)
    ws.close()
  })

  it('does not let a revoked Session cross the pending WS upgrade window', async () => {
    const second = await rpc('auth/login', {
      email: 'owner@example.test',
      password: 'password',
    })
    const original = deps.humanAuth.authenticateHumanToken.bind(deps.humanAuth)
    let authenticated!: () => void
    const reached = new Promise<void>((resolve) => {
      authenticated = resolve
    })
    let release!: () => void
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    deps.humanAuth.authenticateHumanToken = async (rawToken) => {
      const principal = await original(rawToken)
      if (rawToken === second.body.token) {
        authenticated()
        await gate
      }
      return principal
    }

    const outcome = connect(second.body.token).then(
      (ws) => {
        ws.terminate()
        return 'opened'
      },
      () => 'rejected',
    )
    await reached
    await deps.humanAuth.logout(second.body.token)
    release()
    expect(await outcome).toBe('rejected')
    expect(revocationBarrierSize()).toBe(0)
  })

  it('releases sequential revocations when no WS upgrade is pending', async () => {
    for (let index = 1; index <= 50; index++) {
      const session = await seedHuman(`barrier-${index}@example.test`, `Barrier ${index}`, index)
      await deps.humanAuth.logout(session.token)
      expect(revocationBarrierSize()).toBe(0)
    }
  })

  it('queues Human WS live projection before sending so event IDs stay ordered', async () => {
    const repo = await rpc(
      'repo/create',
      {
        name: 'WS order',
        repoType: 'git',
        gitUrl: 'git@example.test:ws-order.git',
      },
      { token: ownerToken },
    )
    const task = await rpc(
      'task/create',
      { repoId: repo.body.id, title: 'WS order' },
      { token: ownerToken },
    )
    const ws = await connect(ownerToken)
    const received: Record<string, any>[] = []
    ws.on('message', (value) => received.push(JSON.parse(String(value))))
    ws.send(
      JSON.stringify({
        type: 'subscribe-task',
        requestId: 'ordered',
        taskId: task.body.id,
        lastEventId: task.body.lastEventId,
      }),
    )
    await waitFor(() => received.some((frame) => frame.type === 'subscribe-task-response'))

    let release!: () => void
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    let delayed = false
    projectEventsHook = async (projectDeps, signer, rows) => {
      if (rows.some((row) => row.content === 'first')) {
        delayed = true
        await gate
      }
      return projectHumanEvents(projectDeps, signer, rows)
    }
    const first = await rpc(
      'comment/create',
      { taskId: task.body.id, content: 'first' },
      { token: ownerToken },
    )
    await waitFor(() => delayed)
    const second = await rpc(
      'comment/create',
      { taskId: task.body.id, content: 'second' },
      { token: ownerToken },
    )
    release()
    await waitFor(() => received.filter((frame) => frame.type === 'task-event').length === 2)
    expect(
      received.filter((frame) => frame.type === 'task-event').map((frame) => frame.event.id),
    ).toEqual([first.body.id, second.body.id])
    ws.close()
  })

  it('keeps an authorized write successful when its Session is revoked before projection', async () => {
    const form = new FormData()
    form.set('file', new Blob(['race']), 'race.txt')
    const upload = await fetch(`${base}/api/attachment/upload`, {
      method: 'POST',
      headers: { authorization: `Bearer ${ownerToken}` },
      body: form,
    })
    const attachment = (await upload.json()) as { attachmentRef: string }
    const repo = await rpc(
      'repo/create',
      {
        name: 'Projection race',
        repoType: 'git',
        gitUrl: 'git@example.test:race.git',
      },
      { token: ownerToken },
    )
    const task = await rpc(
      'task/create',
      { repoId: repo.body.id, title: 'Projection race' },
      { token: ownerToken },
    )
    let entered!: () => void
    const reached = new Promise<void>((resolve) => {
      entered = resolve
    })
    let release!: () => void
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    projectResultHook = async (
      projectDeps: ServerDependencies,
      signer: HumanFileSigner,
      method: string,
      value: unknown,
    ) => {
      if (method === 'comment/create') {
        entered()
        await gate
      }
      return projectHumanRpcResult(projectDeps, signer, method, value)
    }
    const writing = rpc(
      'comment/create',
      { taskId: task.body.id, content: `[race](${attachment.attachmentRef})` },
      { token: ownerToken },
    )
    await reached
    await deps.humanAuth.logout(ownerToken)
    release()
    const written = await writing
    expect(written.response.status).toBe(200)
    expect(written.body.fileAccessPaths[attachment.attachmentRef]).toMatch(/^\/api\/attachment\//)
    expect(
      (await fetch(`${base}${written.body.fileAccessPaths[attachment.attachmentRef]}`)).status,
    ).toBe(401)
    const count = await target.one<{ count: number }>(
      `SELECT COUNT(*)::int AS count FROM "taskEvents" WHERE "taskId"=$1 AND "content" LIKE '[race]%'`,
      [task.body.id],
    )
    expect(count?.count).toBe(1)
  })
})
