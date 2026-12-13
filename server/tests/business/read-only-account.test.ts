import { mkdtempSync, rmSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { buildApp } from '../../src/app-builder.js'
import { computerTokenHash } from '../../src/computer-token.js'
import { createServerDependencies, type ServerDependencies } from '../../src/dependencies.js'
import { toNodeHandler } from '../../src/http-bridge.js'
import { provisionInitialOwner } from '../../src/owner-provisioning.js'
import { createRouter } from '../../src/router-setup.js'
import { createTestDaemonTransport } from '../fixtures/daemon-transport.js'
import { type OpenTestDatabase, openTestDatabase } from '../fixtures/postgres.js'
import { encryptSeededSecrets } from '../fixtures/secrets.js'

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

  async function agentRpc(
    computerToken: string,
    sessionId: number,
    method: string,
    body: unknown = {},
  ) {
    const response = await fetch(`${base}/api/${method}`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Computer ${computerToken}`,
        'x-beecodeai-caller-session-id': String(sessionId),
      },
      body: JSON.stringify(body),
    })
    return { response, body: (await response.json()) as Record<string, unknown> }
  }

  async function computerRpc(computerToken: string, method: string, body: unknown = {}) {
    const response = await fetch(`${base}/api/${method}`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Computer ${computerToken}`,
      },
      body: JSON.stringify(body),
    })
    return { response, body: (await response.json()) as Record<string, unknown> }
  }

  async function seedMember(account: string) {
    const invite = await deps.humanAuth.createInvite(account, ownerId)
    const completed = await deps.humanAuth.completeInvite({
      account,
      inviteCode: invite.inviteCode,
      displayName: account,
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
    await provisionInitialOwner(deps.db.orm, Date.now())
    server = createServer(toNodeHandler(buildApp({ deps, router: createRouter() }), deps))
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const address = server.address()
    if (!address || typeof address === 'string') throw new Error('missing server address')
    base = `http://127.0.0.1:${address.port}`

    const bootstrap = await rpc('auth/bootstrap', {
      bootstrapCode: BOOTSTRAP_CODE,
      account: 'admin',
      displayName: '管理员',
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

  it('只读账号可以调用页面加载需要的纯读接口，不会被只读门禁拦成弹窗', async () => {
    await rpc('user/setReadOnly', { id: readerId, isReadOnly: true }, ownerToken)

    // 这三个是电脑详情页 / 代码库编辑页挂载即读的纯读接口（task 44322）。
    // 参数故意指向不存在或不归属的资源：只断言「没有被只读门禁拒绝」，
    // 具体的业务错误（电脑/仓库不存在等）归 handler 管。
    for (const [method, params] of [
      ['computer/giteaStatus', { computerId: 999_999 }],
      ['computer/gitKeyStatus', { computerId: 999_999 }],
      ['repo/pushMirrorGet', { repoId: 999_999 }],
    ] as const) {
      const result = await rpc(method, params, readerToken)
      expect(result.body.code, method).not.toBe('ReadOnlyAccount')
    }

    // 阴性对照：同一次只读会话里，写接口仍然被拒。
    const denied = await rpc('computer/installConfig', { id: 999_999 }, readerToken)
    expect(denied.response.status).toBe(403)
    expect(denied.body.code).toBe('ReadOnlyAccount')
  })

  it('只读账号名下有已注册电脑也拿不到安装配置', async () => {
    // 只读账号 + 名下有电脑：修复前这条路径会签发注册码，再经 enroll 换回 computerToken。
    const created = await rpc('computer/create', { name: 'Reader laptop' }, readerToken)
    expect(created.response.status).toBe(200)
    const computerId = created.body.computerId as number

    // 先以可写身份完成一次签发 + 注册：证明 owner 校验本来会放行，且电脑已持有 computerToken。
    const issued = await rpc('computer/installConfig', { id: computerId }, readerToken)
    expect(issued.response.status).toBe(200)
    const code = JSON.parse(
      Buffer.from(
        String(issued.body.installOptions[0].daemonInstallConfig).slice('beecodeai_'.length),
        'base64url',
      ).toString('utf8'),
    ).enrollmentCode as string
    const enrolled = await fetch(`${base}/api/daemon/computer/enroll`, {
      method: 'POST',
      headers: { authorization: `Bearer ${code}`, 'content-type': 'application/json' },
      body: JSON.stringify({ computerId }),
    })
    expect(enrolled.status).toBe(200)
    const before = await target.one<{ enrollmentCode: string; enrollmentExpiresAt: Date }>(
      'SELECT "enrollmentCode", "enrollmentExpiresAt" FROM computers WHERE id = $1',
      [computerId],
    )

    await rpc('user/setReadOnly', { id: readerId, isReadOnly: true }, ownerToken)

    const denied = await rpc('computer/installConfig', { id: computerId }, readerToken)
    expect(denied.response.status).toBe(403)
    expect(denied.body.code).toBe('ReadOnlyAccount')
    expect(denied.body.data).toEqual({ qrImageUrl: QR })

    // 拒绝发生在 handler 之前：注册码没有重签、也没有续期。
    // 密文含随机 IV，任何一次 installConfig（即使只复用注册码）都会重写密文与过期时间。
    const after = await target.one<{ enrollmentCode: string; enrollmentExpiresAt: Date }>(
      'SELECT "enrollmentCode", "enrollmentExpiresAt" FROM computers WHERE id = $1',
      [computerId],
    )
    expect(after?.enrollmentCode).toBe(before?.enrollmentCode)
    expect(after?.enrollmentExpiresAt).toEqual(before?.enrollmentExpiresAt)

    // 阴性对照：同一台电脑、同一个 owner，取消只读后仍能正常拿到安装配置。
    await rpc('user/setReadOnly', { id: readerId, isReadOnly: false }, ownerToken)
    const allowed = await rpc('computer/installConfig', { id: computerId }, readerToken)
    expect(allowed.response.status).toBe(200)
  })

  it('只读 owner 的 Agent/Computer 业务 RPC 全拒，状态接口保留，普通账号不受影响', async () => {
    const readerComputerToken = `9001.${Buffer.alloc(32, 0x91).toString('base64url')}`
    const ownerComputerToken = `9002.${Buffer.alloc(32, 0x92).toString('base64url')}`

    await target.client.query(
      `INSERT INTO "computers" ("id","ownerUserId","name","instanceId","tokenHash","createdAt","updatedAt")
       VALUES (9001,$1,'Reader PC','reader-inst',$2,1,1),(9002,$3,'Owner PC','owner-inst',$4,1,1)`,
      [
        readerId,
        computerTokenHash(readerComputerToken),
        ownerId,
        computerTokenHash(ownerComputerToken),
      ],
    )
    await target.client.query(
      `INSERT INTO "agents" ("id","computerId","name","runtimeType","createdAt","updatedAt")
       VALUES (9001,9001,'Reader Agent','claude',1,1),(9002,9002,'Owner Agent','claude',1,1)`,
    )
    await target.client.query(
      `INSERT INTO "sessions" ("id","taskId","agentId","computerId","desiredState","createdAt","updatedAt")
       VALUES (9001,1,9001,9001,'active',1,1),(9002,1,9002,9002,'active',1,1)`,
    )
    await encryptSeededSecrets(target.database.orm)

    // 只读前的基线：Agent 可读，Computer 状态接口 200。
    expect((await agentRpc(readerComputerToken, 9001, 'task/list')).response.status).toBe(200)
    expect(
      (
        await computerRpc(readerComputerToken, 'daemon/computer/heartbeat', {
          computerId: 9001,
          instanceId: 'reader-inst',
          reportSeq: 1,
          sessions: [],
        })
      ).response.status,
    ).toBe(200)

    const issued = await rpc('computer/installConfig', { id: 9001 }, readerToken)
    expect(issued.response.status).toBe(200)
    const enrollmentCode = JSON.parse(
      Buffer.from(
        String(issued.body.installOptions[0].daemonInstallConfig).slice('beecodeai_'.length),
        'base64url',
      ).toString('utf8'),
    ).enrollmentCode as string

    await rpc('user/setReadOnly', { id: readerId, isReadOnly: true }, ownerToken)

    // Agent：读也拒、写也拒。
    for (const method of ['task/list', 'comment/create', 'credential/list', 'workfile/create']) {
      const result = await agentRpc(readerComputerToken, 9001, method)
      expect(result.response.status, method).toBe(403)
      expect(result.body.code, method).toBe('ReadOnlyAccount')
    }

    // Computer：四个状态/自读接口保留。
    expect(
      (
        await computerRpc(readerComputerToken, 'daemon/computer/heartbeat', {
          computerId: 9001,
          instanceId: 'reader-inst',
          reportSeq: 2,
          sessions: [],
        })
      ).response.status,
    ).toBe(200)
    expect(
      (
        await computerRpc(readerComputerToken, 'daemon/desktop/sync', {
          installedBuildId: null,
          status: 'ok',
        })
      ).response.status,
    ).toBe(200)
    expect(
      (
        await computerRpc(readerComputerToken, 'daemon/task/cleanupCandidates', {
          taskIds: [1],
        })
      ).response.status,
    ).toBe(200)
    // 接入器自读名称与在线状态：只读 owner 的电脑也要能刷新，否则名称永远出不来。
    expect((await computerRpc(readerComputerToken, 'daemon/computer/info')).response.status).toBe(
      200,
    )

    // Computer：6 个业务接口 403。
    for (const method of [
      'daemon/credential/materialize',
      'daemon/provider/materialize',
      'daemon/executionContext/get',
      'daemon/session/binding/get',
      'daemon/session/contextReset',
      'daemon/session/taskEventsCatchUp',
    ]) {
      const result = await computerRpc(readerComputerToken, method)
      expect(result.response.status, method).toBe(403)
      expect(result.body.code, method).toBe('ReadOnlyAccount')
    }

    // 二进制读取旁路：Computer 令牌 403；人类 accessToken 不受影响。
    const attachment = await fetch(`${base}/api/attachment/1`, {
      headers: { authorization: `Computer ${readerComputerToken}` },
    })
    expect(attachment.status).toBe(403)
    expect(((await attachment.json()) as { code: string }).code).toBe('ReadOnlyAccount')
    const workfile = await fetch(`${base}/api/workfile/9001/1.md`, {
      headers: { authorization: `Computer ${readerComputerToken}` },
    })
    expect(workfile.status).toBe(403)
    expect(((await workfile.json()) as { code: string }).code).toBe('ReadOnlyAccount')

    // 附件上传旁路：Agent 令牌 403。
    const form = new FormData()
    form.append('taskId', '1')
    form.append('file', new Blob(['x']), 'x.txt')
    const upload = await fetch(`${base}/api/attachment/upload`, {
      method: 'POST',
      headers: {
        authorization: `Computer ${readerComputerToken}`,
        'x-beecodeai-caller-session-id': '9001',
      },
      body: form,
    })
    expect(upload.status).toBe(403)
    expect(((await upload.json()) as { code: string }).code).toBe('ReadOnlyAccount')

    // enroll：注册码在只读前签发，只读后拒绝。
    const enrolled = await fetch(`${base}/api/daemon/computer/enroll`, {
      method: 'POST',
      headers: { authorization: `Bearer ${enrollmentCode}`, 'content-type': 'application/json' },
      body: JSON.stringify({ computerId: 9001 }),
    })
    expect(enrolled.status).toBe(403)
    expect(((await enrolled.json()) as { code: string }).code).toBe('ReadOnlyAccount')

    // 普通账号的 Agent/Computer 不受影响。
    expect((await agentRpc(ownerComputerToken, 9002, 'task/list')).response.status).toBe(200)
    expect(
      (
        await computerRpc(ownerComputerToken, 'daemon/computer/heartbeat', {
          computerId: 9002,
          instanceId: 'owner-inst',
          reportSeq: 1,
          sessions: [],
        })
      ).response.status,
    ).toBe(200)

    // 恢复只读：不再返回 ReadOnlyAccount。
    await rpc('user/setReadOnly', { id: readerId, isReadOnly: false }, ownerToken)
    const restoredAgent = await agentRpc(readerComputerToken, 9001, 'task/list')
    expect(restoredAgent.response.status).toBe(200)
    expect(restoredAgent.body.code).not.toBe('ReadOnlyAccount')
    const restoredComputer = await computerRpc(readerComputerToken, 'daemon/computer/heartbeat', {
      computerId: 9001,
      instanceId: 'reader-inst',
      reportSeq: 3,
      sessions: [],
    })
    expect(restoredComputer.response.status).toBe(200)
  })
})
