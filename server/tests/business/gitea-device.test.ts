import { mkdirSync, rmSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { buildApp } from '../../src/app-builder.js'
import { createServerDependencies } from '../../src/dependencies.js'
import { toNodeHandler } from '../../src/http-bridge.js'
import { createRouter } from '../../src/router-setup.js'
import {
  clearTestDaemonEndpoint,
  createTestDaemonTransport,
  setTestDaemonEndpoint,
} from '../fixtures/daemon-transport.js'
import { humanHeaders, seedHumanSession } from '../fixtures/human-session.js'
import { type OpenTestDatabase, openTestDatabase } from '../fixtures/postgres.js'

const URL_KEY = 'BEECODEAI_SERVER_GITEA_URL'
const TOKEN_KEY = 'BEECODEAI_SERVER_GITEA_SERVICE_TOKEN'
const SERVICE_TOKEN = 'service-token-abc'
const DEVICE_SECRET = 'device-secret-40chars-abcdefghijklmnopq'
const USERNAME = 'alice'
const SUB = '42'

let center: Server
let base: string
let target: OpenTestDatabase
let superToken: string
let memberToken: string
let computerId: number
const servers: Server[] = []
const savedEnv = new Map<string, string | undefined>()
const attachmentDir = join(process.cwd(), '..', 'tmp', 'gitea-device-attachments')

interface Capture {
  method: string
  path: string
  authorization: string | undefined
  body: string
}

async function startFakeGitea(
  respond: (capture: Capture) => { status?: number; body?: unknown },
): Promise<{ url: string; requests: Capture[] }> {
  const requests: Capture[] = []
  const server = createServer((req, res) => {
    const chunks: Buffer[] = []
    req.on('data', (chunk) => chunks.push(Buffer.from(chunk)))
    req.on('end', () => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1')
      const capture: Capture = {
        method: req.method ?? 'GET',
        path: url.pathname,
        authorization: req.headers.authorization,
        body: Buffer.concat(chunks).toString('utf8'),
      }
      requests.push(capture)
      const result = respond(capture)
      res.statusCode = result.status ?? 200
      res.setHeader('content-type', 'application/json')
      if (result.status === 204) res.end()
      else res.end(JSON.stringify(result.body ?? {}))
    })
  })
  servers.push(server)
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('missing address')
  return { url: 'http://127.0.0.1:' + address.port, requests }
}

interface DaemonState {
  configure?: unknown
  status?: unknown
  clear?: unknown
}

async function startFakeDaemon(state: DaemonState): Promise<{ url: string; requests: Capture[] }> {
  const requests: Capture[] = []
  const server = createServer((req, res) => {
    const chunks: Buffer[] = []
    req.on('data', (chunk) => chunks.push(Buffer.from(chunk)))
    req.on('end', () => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1')
      const capture: Capture = {
        method: req.method ?? 'GET',
        path: url.pathname,
        authorization: req.headers.authorization,
        body: Buffer.concat(chunks).toString('utf8'),
      }
      requests.push(capture)
      const action = capture.path.replace('/api/daemon/', '')
      const body =
        action === 'gitea/configure'
          ? state.configure
          : action === 'gitea/status'
            ? state.status
            : action === 'gitea/clear'
              ? state.clear
              : undefined
      if (body === undefined) {
        res.statusCode = 404
        res.setHeader('content-type', 'application/json')
        res.end(JSON.stringify({ code: 'MethodNotFound', message: 'Method not found' }))
        return
      }
      res.statusCode = 200
      res.setHeader('content-type', 'application/json')
      res.end(JSON.stringify(body))
    })
  })
  servers.push(server)
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('missing address')
  return { url: 'http://127.0.0.1:' + address.port, requests }
}

function giteaUsers(users: unknown[]): (capture: Capture) => { status?: number; body?: unknown } {
  return (capture) => {
    if (capture.method === 'GET' && capture.path === '/api/v1/admin/users') return { body: users }
    if (capture.method === 'GET' && capture.path === '/api/v1/users/' + USERNAME + '/tokens')
      return { body: [] }
    if (capture.method === 'POST' && capture.path === '/api/v1/users/' + USERNAME + '/tokens')
      return { status: 201, body: { id: 5, sha1: DEVICE_SECRET } }
    if (
      capture.method === 'DELETE' &&
      capture.path.startsWith('/api/v1/users/' + USERNAME + '/tokens/')
    )
      return { status: 204 }
    return { status: 404, body: {} }
  }
}

async function rpc(
  method: string,
  params: unknown = {},
  token: string = superToken,
): Promise<{ response: Response; body: Record<string, unknown> }> {
  const response = await fetch(base + '/api/' + method, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...humanHeaders(token) },
    body: JSON.stringify(params),
  })
  return { response, body: (await response.json()) as Record<string, unknown> }
}

beforeEach(async () => {
  mkdirSync(attachmentDir, { recursive: true })
  target = await openTestDatabase('gitea_device')
  superToken = await seedHumanSession(target.database, 'gitea-super', { isSuperAdmin: true })
  memberToken = await seedHumanSession(target.database, 'gitea-member')
  const deps = createServerDependencies(target.database, {
    daemonTransport: createTestDaemonTransport(target.database),
    publicUrl: 'https://center.example.test',
    attachmentDir,
  })
  const app = buildApp({ deps, router: createRouter() })
  center = createServer(toNodeHandler(app, deps))
  await new Promise<void>((resolve) => center.listen(0, '127.0.0.1', resolve))
  const address = center.address()
  if (!address || typeof address === 'string') throw new Error('missing address')
  base = 'http://127.0.0.1:' + address.port
  const created = await rpc('computer/create', { name: 'pc-1' })
  computerId = Number(created.body.computerId)
  for (const key of [URL_KEY, TOKEN_KEY]) savedEnv.set(key, process.env[key])
  process.env[TOKEN_KEY] = SERVICE_TOKEN
})

afterEach(async () => {
  clearTestDaemonEndpoint(computerId)
  await new Promise<void>((resolve) => center.close(() => resolve()))
  while (servers.length > 0) {
    const server = servers.pop()
    if (server) await new Promise<void>((resolve) => server.close(() => resolve()))
  }
  await target.cleanup()
  rmSync(attachmentDir, { recursive: true, force: true })
  for (const [key, value] of savedEnv) {
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
  savedEnv.clear()
  vi.restoreAllMocks()
})

const configureResponse = {
  ok: true,
  configuredAt: 1,
  teaInstalled: true,
  teaLoginConfigured: true,
  gitIdentityConfigured: true,
  warnings: [],
}
const statusResponse = {
  configured: true,
  username: USERNAME,
  teaInstalled: true,
  teaLoginConfigured: true,
  gitIdentityConfigured: true,
  warnings: [],
}
const clearResponse = { ok: true, netrcCleared: true, teaLoginCleared: true, warnings: [] }

describe('computer/giteaConfigure', () => {
  it('creates a device token for the owner and passes it to the daemon without persisting it', async () => {
    const gitea = await startFakeGitea(
      giteaUsers([{ login: USERNAME, login_name: SUB, source_id: 7 }]),
    )
    process.env[URL_KEY] = gitea.url
    const daemon = await startFakeDaemon({ configure: configureResponse })
    setTestDaemonEndpoint(computerId, daemon.url)

    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => undefined)

    const { response, body } = await rpc('computer/giteaConfigure', { computerId })

    expect(response.status).toBe(200)
    expect(body).toEqual({
      username: USERNAME,
      configuredAt: 1,
      teaInstalled: true,
      teaLoginConfigured: true,
      gitIdentityConfigured: true,
      warnings: [],
    })
    expect(JSON.stringify(body)).not.toContain(DEVICE_SECRET)
    expect(daemon.requests).toHaveLength(1)
    expect(daemon.requests[0]?.path).toBe('/api/daemon/gitea/configure')
    const daemonBody = JSON.parse(daemon.requests[0]?.body ?? '{}')
    expect(daemonBody.token).toBe(DEVICE_SECRET)
    expect(daemonBody.giteaUrl).toBe(gitea.url)
    expect(daemonBody.username).toBe(USERNAME)
    const serializedLogs = JSON.stringify(logSpy.mock.calls)
    expect(serializedLogs).not.toContain(DEVICE_SECRET)
    // token 端点用 Basic，用户解析用 token 头
    const userCall = gitea.requests.find((call) => call.path === '/api/v1/admin/users')
    expect(userCall?.authorization).toBe('token ' + SERVICE_TOKEN)
    const tokenCall = gitea.requests.find((call) => call.method === 'POST')
    expect(tokenCall?.authorization ?? '').toMatch(/^Basic /)
  })

  it('denies a member who is not the device owner', async () => {
    const gitea = await startFakeGitea(
      giteaUsers([{ login: USERNAME, login_name: SUB, source_id: 7 }]),
    )
    process.env[URL_KEY] = gitea.url
    const daemon = await startFakeDaemon({ configure: configureResponse })
    setTestDaemonEndpoint(computerId, daemon.url)
    const { response, body } = await rpc('computer/giteaConfigure', { computerId }, memberToken)
    expect(response.status).toBe(403)
    expect(body.code).toBe('PermissionDenied')
    expect(body.message).toBe('你没有权限配置这台电脑的 Gitea 身份')
    expect(daemon.requests).toHaveLength(0)
  })

  it('maps a missing Gitea user to gitea_user_not_found', async () => {
    const gitea = await startFakeGitea(giteaUsers([]))
    process.env[URL_KEY] = gitea.url
    const daemon = await startFakeDaemon({ configure: configureResponse })
    setTestDaemonEndpoint(computerId, daemon.url)
    const { response, body } = await rpc('computer/giteaConfigure', { computerId })
    expect(response.status).toBe(409)
    expect(body.code).toBe('gitea_user_not_found')
    expect(body.message).toContain('电脑所有者')
  })

  it('maps a token endpoint 403 to gitea_service_token_invalid', async () => {
    const gitea = await startFakeGitea((capture) => {
      if (capture.method === 'GET' && capture.path === '/api/v1/admin/users')
        return { body: [{ login: USERNAME, login_name: SUB, source_id: 7 }] }
      if (capture.method === 'GET') return { body: [{ id: 1, name: 'beecodeai-' + computerId }] }
      if (capture.method === 'DELETE') return { status: 204 }
      return { status: 403, body: {} }
    })
    process.env[URL_KEY] = gitea.url
    const daemon = await startFakeDaemon({ configure: configureResponse })
    setTestDaemonEndpoint(computerId, daemon.url)
    const { response, body } = await rpc('computer/giteaConfigure', { computerId })
    expect(response.status).toBe(401)
    expect(body.code).toBe('gitea_service_token_invalid')
  })
})

describe('computer/giteaStatus', () => {
  it('returns the daemon facts and only queries the host when configured', async () => {
    const daemon = await startFakeDaemon({ status: statusResponse })
    setTestDaemonEndpoint(computerId, daemon.url)
    process.env[URL_KEY] = 'http://gitea.example.com:13300'
    const { body } = await rpc('computer/giteaStatus', { computerId })
    expect(body).toEqual(statusResponse)
    delete process.env[URL_KEY]
    const notConfigured = await rpc('computer/giteaStatus', { computerId })
    expect(notConfigured.body.configured).toBe(false)
    expect(notConfigured.body.teaInstalled).toBe(true)
  })
})

describe('computer/giteaClear', () => {
  it('revokes the token then clears local config, and is idempotent on retry', async () => {
    let tokenPresent = true
    const gitea = await startFakeGitea((capture) => {
      if (capture.method === 'GET' && capture.path === '/api/v1/admin/users')
        return { body: [{ login: USERNAME, login_name: SUB, source_id: 7 }] }
      if (capture.method === 'GET') {
        return { body: tokenPresent ? [{ id: 1, name: 'beecodeai-' + computerId }] : [] }
      }
      if (capture.method === 'DELETE') {
        tokenPresent = false
        return { status: 204 }
      }
      return { status: 404, body: {} }
    })
    process.env[URL_KEY] = gitea.url
    const daemon = await startFakeDaemon({ clear: clearResponse })
    setTestDaemonEndpoint(computerId, daemon.url)
    const first = await rpc('computer/giteaClear', { computerId })
    expect(first.response.status).toBe(200)
    expect(first.body).toEqual({ ok: true, tokenRevoked: true, deviceCleared: true, warnings: [] })
    // 第二次：token 已不存在（GET 返回空，DELETE 不会发生）
    const second = await rpc('computer/giteaClear', { computerId })
    expect(second.body.tokenRevoked).toBe(false)
    expect(second.body.deviceCleared).toBe(true)
    expect((second.body.warnings as string[]).join(' ')).toContain('Gitea 令牌已不存在')
  })

  it('hard-fails gitea_config_incomplete when the service token is missing and never calls the daemon', async () => {
    const gitea = await startFakeGitea(
      giteaUsers([{ login: USERNAME, login_name: SUB, source_id: 7 }]),
    )
    process.env[URL_KEY] = gitea.url
    delete process.env[TOKEN_KEY]
    const daemon = await startFakeDaemon({ clear: clearResponse })
    setTestDaemonEndpoint(computerId, daemon.url)
    const { response, body } = await rpc('computer/giteaClear', { computerId })
    expect(response.status).toBe(400)
    expect(body.code).toBe('gitea_config_incomplete')
    expect(daemon.requests).toHaveLength(0)
  })

  it('keeps tokenRevoked when the daemon is offline and reports deviceCleared=false', async () => {
    const gitea = await startFakeGitea((capture) => {
      if (capture.method === 'GET' && capture.path === '/api/v1/admin/users')
        return { body: [{ login: USERNAME, login_name: SUB, source_id: 7 }] }
      if (capture.method === 'GET') return { body: [{ id: 1, name: 'beecodeai-' + computerId }] }
      if (capture.method === 'DELETE') return { status: 204 }
      return { status: 404, body: {} }
    })
    process.env[URL_KEY] = gitea.url
    setTestDaemonEndpoint(computerId, 'http://127.0.0.1:1')
    const { response, body } = await rpc('computer/giteaClear', { computerId })
    expect(response.status).toBe(200)
    expect(body.tokenRevoked).toBe(true)
    expect(body.deviceCleared).toBe(false)
    expect((body.warnings as string[]).join(' ')).toContain('电脑端')
  })
})
