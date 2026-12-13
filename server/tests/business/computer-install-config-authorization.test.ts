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
import { humanHeaders, seedHumanSession } from '../fixtures/human-session.js'
import { type OpenTestDatabase, openTestDatabase } from '../fixtures/postgres.js'

let root: string
let target: OpenTestDatabase
let deps: ServerDependencies
let server: Server
let base: string
let ownerToken: string
let memberToken: string
let superadminToken: string

function decodeInstallConfig(value: unknown): {
  enrollmentCode: string
  serverUrl: string
  computerId: number
} {
  const text = String(value)
  const payload = text.slice('beecodeai_'.length)
  return JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')) as {
    enrollmentCode: string
    serverUrl: string
    computerId: number
  }
}

async function rpc(method: string, body: unknown, token: string) {
  const response = await fetch(`${base}/api/${method}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...humanHeaders(token) },
    body: JSON.stringify(body),
  })
  return { response, body: (await response.json()) as Record<string, unknown> }
}

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), 'computer-install-auth-'))
  target = await openTestDatabase('computer_install_auth')
  ownerToken = await seedHumanSession(target.database, 'owner')
  memberToken = await seedHumanSession(target.database, 'member')
  superadminToken = await seedHumanSession(target.database, 'superadmin', { isSuperAdmin: true })
  deps = createServerDependencies(target.database, {
    daemonTransport: createTestDaemonTransport(target.database),
    publicUrl: 'https://center.example.test',
    internalUrl: 'http://server.tailnet.test:9630',
    attachmentDir: join(root, 'attachments'),
  })
  server = createServer(toNodeHandler(buildApp({ deps, router: createRouter() }), deps))
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('missing address')
  base = `http://127.0.0.1:${address.port}`
})

afterEach(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()))
  await target.cleanup()
  rmSync(root, { recursive: true, force: true })
})

describe('computer/installConfig authorization', () => {
  it('issues the enrollment code only to the owner or a superadmin', async () => {
    const created = await rpc('computer/create', { name: 'Owner laptop' }, ownerToken)
    expect(created.response.status).toBe(200)
    const computerId = created.body.computerId as number

    // 修复前任意成员都能拿到他人 Computer 的注册码；现在必须是 owner 或超管。
    const denied = await rpc('computer/installConfig', { id: computerId }, memberToken)
    expect(denied.response.status).toBe(403)
    expect(denied.body).toMatchObject({ code: 'PermissionDenied' })
    // B1 阴性对照：目标离线也先判归属（403），不是 ComputerOffline(503)。
    expect(denied.body.code).not.toBe('ComputerOffline')

    const byOwner = await rpc('computer/installConfig', { id: computerId }, ownerToken)
    expect(byOwner.response.status).toBe(200)
    expect(byOwner.body).toMatchObject({
      computerId,
      installOptions: [{ daemonInstallConfig: expect.stringMatching(/^beecodeai_/) }],
    })

    const bySuperadmin = await rpc('computer/installConfig', { id: computerId }, superadminToken)
    expect(bySuperadmin.response.status).toBe(200)
    // TTL 内复用同一注册码：owner 与超管拿到同一个 code。
    expect(
      decodeInstallConfig(bySuperadmin.body.installOptions[0].daemonInstallConfig).enrollmentCode,
    ).toBe(decodeInstallConfig(byOwner.body.installOptions[0].daemonInstallConfig).enrollmentCode)
  })

  it('returns 404 for a missing computer and never leaks a deleted computer to a non-owner', async () => {
    const created = await rpc('computer/create', { name: 'Deleted laptop' }, ownerToken)
    const computerId = created.body.computerId as number

    const missing = await rpc('computer/installConfig', { id: computerId + 999 }, memberToken)
    expect(missing.response.status).toBe(404)
    expect(missing.body).toMatchObject({ code: 'ComputerNotFound' })

    expect((await rpc('computer/delete', { id: computerId }, ownerToken)).response.status).toBe(200)

    const deniedDeleted = await rpc('computer/installConfig', { id: computerId }, memberToken)
    expect(deniedDeleted.response.status).toBe(403)
    expect(deniedDeleted.body).toMatchObject({ code: 'PermissionDenied' })

    const ownerDeleted = await rpc('computer/installConfig', { id: computerId }, ownerToken)
    expect(ownerDeleted.response.status).toBe(404)
    expect(ownerDeleted.body).toMatchObject({ code: 'ComputerNotFound' })
  })

  it('prepareInstallConfig re-encodes anonymously for the request host and keeps 127.0.0.1', async () => {
    const created = await rpc('computer/create', { name: 'Prepare laptop' }, ownerToken)
    const computerId = created.body.computerId as number
    const installed = await rpc('computer/installConfig', { id: computerId }, ownerToken)
    const original = String(installed.body.installOptions[0].daemonInstallConfig)

    const response = await fetch(`${base}/api/daemon/computer/prepareInstallConfig`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ code: original, serverUrl: base }),
    })
    expect(response.status).toBe(200)
    const prepared = (await response.json()) as {
      code: string
      serverUrl: string
      computerId: number
      name: string
      expiresAt: number
    }
    expect(prepared).toMatchObject({ computerId, name: 'Prepare laptop', serverUrl: base })
    expect(decodeInstallConfig(prepared.code)).toMatchObject({
      computerId,
      serverUrl: base,
      enrollmentCode: decodeInstallConfig(original).enrollmentCode,
    })

    // 原码不消费：同一原码可以重复 prepare。
    const again = await fetch(`${base}/api/daemon/computer/prepareInstallConfig`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ code: original, serverUrl: base }),
    })
    expect(again.status).toBe(200)

    // 新码仍可 enroll。
    const enroll = await fetch(`${base}/api/daemon/computer/enroll`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${decodeInstallConfig(prepared.code).enrollmentCode}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ computerId }),
    })
    expect(enroll.status).toBe(200)
  })

  it('rejects prepareInstallConfig when serverUrl host differs from the request host', async () => {
    const created = await rpc('computer/create', { name: 'Mismatch laptop' }, ownerToken)
    const computerId = created.body.computerId as number
    const installed = await rpc('computer/installConfig', { id: computerId }, ownerToken)
    const response = await fetch(`${base}/api/daemon/computer/prepareInstallConfig`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        code: installed.body.installOptions[0].daemonInstallConfig,
        serverUrl: 'http://evil.example.test:9630',
      }),
    })
    expect(response.status).toBe(400)
    expect(await response.json()).toMatchObject({ code: 'InvalidServerUrl' })
  })

  it('keeps enroll working with the owner-issued code', async () => {
    const created = await rpc('computer/create', { name: 'Enroll laptop' }, ownerToken)
    const computerId = created.body.computerId as number
    const installed = await rpc('computer/installConfig', { id: computerId }, ownerToken)
    const config = decodeInstallConfig(installed.body.installOptions[0].daemonInstallConfig)

    const response = await fetch(`${base}/api/daemon/computer/enroll`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${config.enrollmentCode}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ computerId }),
    })
    expect(response.status).toBe(200)
    const body = (await response.json()) as { computerToken: string }
    expect(body.computerToken.startsWith(`${computerId}.`)).toBe(true)
    // 注册响应只回 token；地址以配置码为准，不再回传 serverUrl/computerId。
    expect(Object.keys(body)).toEqual(['computerToken'])
  })
})
