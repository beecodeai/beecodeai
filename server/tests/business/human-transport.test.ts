import { mkdtempSync, readdirSync, rmSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { WebSocket } from 'ws'
import { buildApp } from '../../src/app-builder.js'
import type { ServerDatabase } from '../../src/db/database.js'
import { createServerDependencies, type ServerDependencies } from '../../src/dependencies.js'
import { toNodeHandler } from '../../src/http-bridge.js'
import { createRouter } from '../../src/router-setup.js'
import { attachStreamWebSocket } from '../../src/ws-stream.js'
import { type OpenTestDatabase, openTestDatabase } from '../fixtures/postgres.js'

type RpcResponse = { response: Response; body: Record<string, any> }

describe('Human transport authentication and projections', () => {
  let target: OpenTestDatabase
  let db: ServerDatabase
  let deps: ServerDependencies
  let server: Server
  let base: string
  let root: string
  let closeWebSocket: () => Promise<void>
  let ownerToken: string

  async function rpc(
    method: string,
    body: unknown = {},
    options: { token?: string; sessionContext?: string } = {},
  ): Promise<RpcResponse> {
    const headers: Record<string, string> = { 'content-type': 'application/json' }
    if (options.token) headers.authorization = `Bearer ${options.token}`
    if (options.sessionContext !== undefined)
      headers['x-beecodeai-session-context'] = options.sessionContext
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
        publicUrl: 'http://center.test',
        attachmentDir: join(root, 'attachments'),
      })
    } finally {
      if (previous === undefined) delete process.env.BEECODEAI_SERVER_BOOTSTRAP_CODE
      else process.env.BEECODEAI_SERVER_BOOTSTRAP_CODE = previous
    }
    await deps.humanAuth.initializeBootstrap()
    server = createServer(toNodeHandler(buildApp({ deps, router: createRouter() }), deps))
    closeWebSocket = attachStreamWebSocket(server, deps).close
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
    await deps.coordinator.stop()
    await target.cleanup()
    rmSync(root, { recursive: true, force: true })
  })

  it('enforces public, Agent Context, Human Bearer, and daemon ordering', async () => {
    expect((await rpc('server/health')).response.status).toBe(200)
    expect((await rpc('task/list')).body.code).toBe('AuthenticationRequired')

    const human = await rpc('task/list', {}, { token: ownerToken })
    expect(human.response.status).toBe(200)
    expect(human.response.headers.get('cache-control')).toBe('private, no-store')

    const invalidContext = await rpc(
      'comment/create',
      { taskId: 1, content: 'x' },
      { token: ownerToken, sessionContext: '' },
    )
    expect(invalidContext.body.code).toBe('InvalidParams')

    const daemonUnknown = await rpc('daemon/not-real')
    expect(daemonUnknown.response.status).toBe(404)
    expect(daemonUnknown.body.code).toBe('MethodNotFound')
  })

  it('rejects multipart before creating a temporary file', async () => {
    const form = new FormData()
    form.set('file', new Blob(['secret']), 'secret.txt')
    const response = await fetch(`${base}/api/attachment/upload`, { method: 'POST', body: form })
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

    expect((await fetch(`${base}${created.body.accessPath}`)).status).toBe(200)
    const named = await fetch(
      `${base}${created.body.accessPath}&name=${encodeURIComponent('新名.txt')}`,
    )
    expect(named.headers.get('referrer-policy')).toBe('no-referrer')
    expect(named.headers.get('content-disposition')).toContain('%E6%96%B0%E5%90%8D.txt')
    expect(await named.text()).toBe('hello')

    const token = new URL(`${base}${created.body.accessPath}`).searchParams.get('accessToken')
    const wrongPath = created.body.accessPath.replace(/\.txt\?/, '.bin?')
    expect((await fetch(`${base}${wrongPath}`)).status).toBe(401)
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

    await rpc('auth/logout', {}, { token: ownerToken })
    expect((await fetch(`${base}${created.body.accessPath}`)).status).toBe(401)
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
      { repoId: repo.body.id, title: 'T', description: `[file](${attachment.attachmentRef})` },
      { token: ownerToken },
    )
    expect(Object.keys(task.body.fileAccessPaths)).toEqual([attachment.attachmentRef])
    const comment = await rpc(
      'comment/create',
      { taskId: task.body.id, content: `![file](${attachment.attachmentRef})` },
      { token: ownerToken },
    )
    expect(comment.body).toMatchObject({
      authorType: 'human',
      authorDisplayName: 'Owner',
    })
    expect(comment.body.authorId).toBeGreaterThan(0)
    expect(Object.keys(comment.body.fileAccessPaths)).toEqual([attachment.attachmentRef])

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
  })

  it('authenticates WS before upgrade, selects only the constant protocol, and closes revoked Sessions', async () => {
    const second = await rpc('auth/login', {
      email: 'owner@example.test',
      password: 'password',
    })
    const connect = (token: string) =>
      new Promise<WebSocket>((resolve, reject) => {
        const ws = new WebSocket(`${base.replace('http:', 'ws:')}/api/ws/stream`, [
          'beecodeai.session',
          `beecodeai.token.${token}`,
        ])
        ws.once('open', () => resolve(ws))
        ws.once('error', reject)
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
})
