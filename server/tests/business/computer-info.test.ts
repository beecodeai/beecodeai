import { mkdtempSync, rmSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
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

function decodeInstallConfig(value: unknown): {
  enrollmentCode: string
  serverUrl: string
  computerId: number
} {
  const payload = String(value).slice('beecodeai_'.length)
  return JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')) as {
    enrollmentCode: string
    serverUrl: string
    computerId: number
  }
}

async function rpc(method: string, body: unknown, headers: Record<string, string>) {
  const response = await fetch(`${base}/api/${method}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify(body),
  })
  return { response, body: (await response.json()) as Record<string, unknown> }
}

/** 建一台电脑、拿安装配置码、enroll，返回接入器用的电脑令牌。 */
async function enrollComputer(name: string): Promise<{ computerId: number; token: string }> {
  const created = await rpc('computer/create', { name }, humanHeaders(ownerToken))
  const computerId = created.body.computerId as number
  const config = await rpc('computer/installConfig', { id: computerId }, humanHeaders(ownerToken))
  const decoded = decodeInstallConfig(config.body.installOptions[0].daemonInstallConfig)
  const enrolled = await rpc(
    'daemon/computer/enroll',
    { computerId },
    { authorization: `Bearer ${decoded.enrollmentCode}` },
  )
  expect(enrolled.response.status).toBe(200)
  return { computerId, token: enrolled.body.computerToken as string }
}

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), 'computer-info-'))
  target = await openTestDatabase('computer_info')
  ownerToken = await seedHumanSession(target.database, 'owner')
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

describe('daemon/computer/info', () => {
  it('returns the current name and online state to the authenticated computer', async () => {
    const { computerId, token } = await enrollComputer('Redmi K80')
    const info = await rpc('daemon/computer/info', {}, { authorization: `Computer ${token}` })
    expect(info.response.status).toBe(200)
    expect(info.body).toEqual({ computerId, name: 'Redmi K80', online: true })

    // 服务器上改名后，接入器刷新即可看到最新名称，不需要重新接入。
    await rpc('computer/rename', { id: computerId, name: '车间测试机' }, humanHeaders(ownerToken))
    const renamed = await rpc('daemon/computer/info', {}, { authorization: `Computer ${token}` })
    expect(renamed.body).toMatchObject({ computerId, name: '车间测试机' })
  })

  it('reports offline when the server has no tunnel for this computer', async () => {
    const { token } = await enrollComputer('Offline laptop')
    const reachable = vi.spyOn(deps.daemonTransport, 'isReachable').mockReturnValue(false)
    const info = await rpc('daemon/computer/info', {}, { authorization: `Computer ${token}` })
    expect(info.body).toMatchObject({ online: false })
    reachable.mockRestore()
  })

  it('rejects requests without a computer credential', async () => {
    const anonymous = await rpc('daemon/computer/info', {}, {})
    expect(anonymous.response.status).toBe(401)
    expect(anonymous.body).toMatchObject({ code: 'CredentialMissing' })

    const human = await rpc('daemon/computer/info', {}, humanHeaders(ownerToken))
    expect(human.response.status).not.toBe(200)
  })

  it('only reads the computer the token belongs to', async () => {
    const first = await enrollComputer('First phone')
    const second = await enrollComputer('Second phone')
    const info = await rpc(
      'daemon/computer/info',
      {},
      { authorization: `Computer ${second.token}` },
    )
    expect(info.body).toMatchObject({ computerId: second.computerId, name: 'Second phone' })
    const other = await rpc(
      'daemon/computer/info',
      {},
      { authorization: `Computer ${first.token}` },
    )
    expect(other.body).toMatchObject({ computerId: first.computerId, name: 'First phone' })
  })
})
