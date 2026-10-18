import { mkdtempSync, rmSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { buildApp } from '../../src/app-builder.js'
import { createServerDependencies, type ServerDependencies } from '../../src/dependencies.js'
import { toNodeHandler } from '../../src/http-bridge.js'
import { createRouter } from '../../src/router-setup.js'
import { createTestDaemonTransport } from '../fixtures/daemon-transport.js'
import { type OpenTestDatabase, openTestDatabase } from '../fixtures/postgres.js'

const BOOTSTRAP_CODE = 'TESTCODE'
const PASSWORD = 'password'
const QR = 'https://demo.test/wechat-qr.png'

describe.sequential('read-only demo account', () => {
  let target: OpenTestDatabase
  let deps: ServerDependencies
  let server: Server
  let base: string
  let root: string
  let ownerToken: string
  let ownerId: number
  let readerToken: string
  let readerId: number
  let memberToken: string

  async function rpc(method: string, body: unknown = {}, token?: string) {
    const headers: Record<string, string> = { 'content-type': 'application/json' }
    if (token) headers.authorization = `Bearer ${token}`
    const response = await fetch(`${base}/api/${method}`, {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
    })
    return { response, body: (await response.json()) as Record<string, unknown> }
  }

  async function seedMember(email: string) {
    const invite = await deps.humanAuth.createInvite(email, ownerId)
    const completed = await deps.humanAuth.completeInvite({
      email,
      inviteCode: invite.inviteCode,
      displayName: email,
      password: PASSWORD,
    })
    return { token: completed.token, userId: completed.user.id }
  }

  beforeEach(async () => {
    root = mkdtempSync(join(tmpdir(), 'read-only-account-'))
    target = await openTestDatabase('read_only_account')
    const previous = process.env.BEECODEAI_SERVER_BOOTSTRAP_CODE
    process.env.BEECODEAI_SERVER_BOOTSTRAP_CODE = BOOTSTRAP_CODE
    try {
      deps = createServerDependencies(target.database, {
        daemonTransport: createTestDaemonTransport(target.database),
        publicUrl: 'http://center.test',
        attachmentDir: join(root, 'attachments'),
        readOnlyQrUrl: QR,
      })
    } finally {
      if (previous === undefined) delete process.env.BEECODEAI_SERVER_BOOTSTRAP_CODE
      else process.env.BEECODEAI_SERVER_BOOTSTRAP_CODE = previous
    }
    await deps.humanAuth.initializeBootstrap()
    server = createServer(toNodeHandler(buildApp({ deps, router: createRouter() }), deps))
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const address = server.address()
    if (!address || typeof address === 'string') throw new Error('missing server address')
    base = `http://127.0.0.1:${address.port}`

    const bootstrap = await rpc('auth/bootstrap', {
      bootstrapCode: BOOTSTRAP_CODE,
      email: 'owner@example.test',
      displayName: 'Owner',
      password: PASSWORD,
    })
    expect(bootstrap.response.status).toBe(200)
    ownerToken = bootstrap.body.token as string
    ownerId = (bootstrap.body.user as { id: number }).id
    const reader = await seedMember('reader@example.test')
    readerToken = reader.token
    readerId = reader.userId
    memberToken = (await seedMember('member@example.test')).token
  })

  afterEach(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()))
    await target.cleanup()
    rmSync(root, { recursive: true, force: true })
  })

  it('blocks writes with ReadOnlyAccount + qr data, keeps browsing allowed', async () => {
    const applied = await rpc('user/setReadOnly', { id: readerId, isReadOnly: true }, ownerToken)
    expect(applied.response.status).toBe(200)
    expect(applied.body.isReadOnly).toBe(true)

    // 浏览：读接口放行。
    expect((await rpc('auth/me', {}, readerToken)).response.status).toBe(200)
    expect((await rpc('user/list', {}, readerToken)).response.status).toBe(200)
    expect((await rpc('task/list', {}, readerToken)).response.status).toBe(200)
    expect((await rpc('repo/list', {}, readerToken)).response.status).toBe(200)

    // 写：Router.dispatch 一处拒绝，并带二维码。
    const denied = await rpc('task/create', { title: 'demo' }, readerToken)
    expect(denied.response.status).toBe(403)
    expect(denied.body.code).toBe('ReadOnlyAccount')
    expect(denied.body.data).toEqual({ qrImageUrl: QR })

    // 附件上传绕过 Router 的那条路也要拦。
    const form = new FormData()
    form.append('taskId', '1')
    form.append('file', new Blob(['x']), 'x.txt')
    const upload = await fetch(`${base}/api/attachment/upload`, {
      method: 'POST',
      headers: { authorization: `Bearer ${readerToken}` },
      body: form,
    })
    expect(upload.status).toBe(403)
    expect(((await upload.json()) as { code: string }).code).toBe('ReadOnlyAccount')
  })

  it('does not affect normal accounts', async () => {
    const result = await rpc('task/create', {}, memberToken)
    expect(result.body.code).not.toBe('ReadOnlyAccount')
  })

  it('only superadmin can toggle, and never on self', async () => {
    expect(
      (await rpc('user/setReadOnly', { id: readerId, isReadOnly: true }, memberToken)).response
        .status,
    ).toBe(403)
    const self = await rpc('user/setReadOnly', { id: ownerId, isReadOnly: true }, ownerToken)
    expect(self.response.status).toBe(409)
    expect(self.body.code).toBe('CannotSetSelfReadOnly')
  })

  it('restores writing after read-only is turned off', async () => {
    await rpc('user/setReadOnly', { id: readerId, isReadOnly: true }, ownerToken)
    await rpc('user/setReadOnly', { id: readerId, isReadOnly: false }, ownerToken)
    const result = await rpc('task/create', {}, readerToken)
    expect(result.body.code).not.toBe('ReadOnlyAccount')
  })
})
