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
  /** 人为延迟回包，用来验证路由预算（默认不发延迟）。 */
  delayMs?: number
  /** 只延迟这个路径；不设则延迟所有路径，避免先置调用把预算吃掉。 */
  delayPath?: string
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
      const respond = () => {
        res.statusCode = 200
        res.setHeader('content-type', 'application/json')
        res.end(JSON.stringify(body))
      }
      if (state.delayMs && (!state.delayPath || state.delayPath === capture.path))
        setTimeout(respond, state.delayMs)
      else respond()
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

const notConfiguredStatus = {
  status: 'not-configured',
  tea: 'missing',
  gitIdentity: 'unset',
  messages: [],
}
const configuringStatus = {
  status: 'configuring',
  giteaUsername: USERNAME,
  tea: 'missing',
  gitIdentity: 'unset',
  messages: [],
  step: 'queued',
}
const readyStatus = {
  status: 'ready',
  giteaUsername: USERNAME,
  tea: 'loggedIn',
  gitIdentity: 'setOwner',
  messages: [],
}
const partialStatus = {
  status: 'partial',
  giteaUsername: USERNAME,
  tea: 'installed',
  gitIdentity: 'setOwner',
  messages: [
    { level: 'warning', code: 'gitea_tea_login_missing', message: 'tea 未登录，PR 功能不可用' },
  ],
}

function messages(body: Record<string, unknown>) {
  return body.messages as Array<{ level: string; code: string; message: string }>
}

async function latestAuditAfter(action: string): Promise<Record<string, unknown> | undefined> {
  const row = await target.one<{ after: Record<string, unknown> | null }>(
    'SELECT "after" FROM "auditEvents" WHERE action = $1 ORDER BY id DESC LIMIT 1',
    [action],
  )
  return row?.after ?? undefined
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

describe('computer/giteaConfigure', () => {
  it('creates a device token, passes renamed fields, and returns GiteaStatus', async () => {
    const gitea = await startFakeGitea(
      giteaUsers([{ login: USERNAME, login_name: SUB, source_id: 7 }]),
    )
    process.env[URL_KEY] = gitea.url
    const daemon = await startFakeDaemon({
      status: notConfiguredStatus,
      configure: configuringStatus,
    })
    setTestDaemonEndpoint(computerId, daemon.url)
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => undefined)

    const { response, body } = await rpc('computer/giteaConfigure', { computerId })

    expect(response.status).toBe(200)
    expect(body).toEqual(configuringStatus)
    expect(JSON.stringify(body)).not.toContain(DEVICE_SECRET)
    expect(daemon.requests.map((request) => request.path)).toEqual([
      '/api/daemon/gitea/status',
      '/api/daemon/gitea/configure',
    ])
    const daemonBody = JSON.parse(daemon.requests[1]?.body ?? '{}')
    expect(daemonBody.token).toBe(DEVICE_SECRET)
    expect(daemonBody.giteaUrl).toBe(gitea.url)
    expect(daemonBody.giteaUsername).toBe(USERNAME)
    expect(typeof daemonBody.gitUserName).toBe('string')
    expect(daemonBody.gitUserName.length).toBeGreaterThan(0)
    expect(daemonBody.gitUserEmail).toContain('@')
    expect(JSON.stringify(logSpy.mock.calls)).not.toContain(DEVICE_SECRET)
    const tokenCall = gitea.requests.find((call) => call.method === 'POST')
    expect(tokenCall?.authorization ?? '').toMatch(/^Basic /)
  })

  it('short-circuits when the daemon is already configuring without rotating the token', async () => {
    const gitea = await startFakeGitea(
      giteaUsers([{ login: USERNAME, login_name: SUB, source_id: 7 }]),
    )
    process.env[URL_KEY] = gitea.url
    const daemon = await startFakeDaemon({ status: configuringStatus })
    setTestDaemonEndpoint(computerId, daemon.url)

    const { response, body } = await rpc('computer/giteaConfigure', { computerId })

    expect(response.status).toBe(200)
    expect(body).toEqual(configuringStatus)
    expect(daemon.requests.map((request) => request.path)).toEqual(['/api/daemon/gitea/status'])
    expect(gitea.requests).toHaveLength(0)
  })

  it('writes a Gitea user lookup failure into messages and returns 200 with the snapshot', async () => {
    const gitea = await startFakeGitea(giteaUsers([]))
    process.env[URL_KEY] = gitea.url
    const daemon = await startFakeDaemon({ status: notConfiguredStatus })
    setTestDaemonEndpoint(computerId, daemon.url)

    const { response, body } = await rpc('computer/giteaConfigure', { computerId })

    expect(response.status).toBe(200)
    expect(body.status).toBe('not-configured')
    expect(messages(body)).toContainEqual(
      expect.objectContaining({ level: 'error', code: 'gitea_user_not_found' }),
    )
    expect(daemon.requests.map((request) => request.path)).toEqual(['/api/daemon/gitea/status'])
  })

  it('replaces a stale snapshot error with the fresh server-side error', async () => {
    const gitea = await startFakeGitea(giteaUsers([]))
    process.env[URL_KEY] = gitea.url
    const daemon = await startFakeDaemon({
      status: {
        ...notConfiguredStatus,
        messages: [
          { level: 'error', code: 'gitea_configure_timeout', message: '配置超时（netrc）' },
        ],
      },
    })
    setTestDaemonEndpoint(computerId, daemon.url)

    const { body } = await rpc('computer/giteaConfigure', { computerId })

    const errors = messages(body).filter((entry) => entry.level === 'error')
    expect(errors).toHaveLength(1)
    expect(errors[0]?.code).toBe('gitea_user_not_found')
  })

  it('returns gitea_not_configured when the server has no Gitea url', async () => {
    delete process.env[URL_KEY]
    const daemon = await startFakeDaemon({ status: notConfiguredStatus })
    setTestDaemonEndpoint(computerId, daemon.url)

    const { response, body } = await rpc('computer/giteaConfigure', { computerId })

    expect(response.status).toBe(200)
    expect(messages(body)).toContainEqual(
      expect.objectContaining({ level: 'error', code: 'gitea_not_configured' }),
    )
    expect(daemon.requests.map((request) => request.path)).toEqual(['/api/daemon/gitea/status'])
    expect(JSON.parse(daemon.requests[0]?.body ?? '{}').giteaUrl).toBeUndefined()
    const after = await latestAuditAfter('computer/giteaConfigure')
    expect(after?.messages).toContain('error:gitea_not_configured')
  })

  it('denies a member who is not the device owner', async () => {
    const gitea = await startFakeGitea(
      giteaUsers([{ login: USERNAME, login_name: SUB, source_id: 7 }]),
    )
    process.env[URL_KEY] = gitea.url
    const daemon = await startFakeDaemon({
      status: notConfiguredStatus,
      configure: configuringStatus,
    })
    setTestDaemonEndpoint(computerId, daemon.url)
    const { response, body } = await rpc('computer/giteaConfigure', { computerId }, memberToken)
    expect(response.status).toBe(403)
    expect(body.code).toBe('PermissionDenied')
    expect(daemon.requests).toHaveLength(0)
  })
})

describe('computer/giteaStatus', () => {
  it('passes the daemon GiteaStatus through for all four states', async () => {
    for (const status of [notConfiguredStatus, configuringStatus, partialStatus, readyStatus]) {
      const daemon = await startFakeDaemon({ status })
      setTestDaemonEndpoint(computerId, daemon.url)
      process.env[URL_KEY] = 'http://gitea.example.com:13300'
      const { response, body } = await rpc('computer/giteaStatus', { computerId })
      expect(response.status).toBe(200)
      expect(body).toEqual(status)
      clearTestDaemonEndpoint(computerId)
    }
  })

  it('passes no giteaUrl when the server has no Gitea url', async () => {
    delete process.env[URL_KEY]
    const daemon = await startFakeDaemon({ status: notConfiguredStatus })
    setTestDaemonEndpoint(computerId, daemon.url)
    const { body } = await rpc('computer/giteaStatus', { computerId })
    expect(body).toEqual(notConfiguredStatus)
    expect(JSON.parse(daemon.requests[0]?.body ?? '{}').giteaUrl).toBeUndefined()
  })
})

describe('computer/giteaClear', () => {
  it('clears locally then revokes the token and returns the post-clear status', async () => {
    let tokenPresent = true
    const gitea = await startFakeGitea((capture) => {
      if (capture.method === 'GET' && capture.path === '/api/v1/admin/users')
        return { body: [{ login: USERNAME, login_name: SUB, source_id: 7 }] }
      if (capture.method === 'GET')
        return { body: tokenPresent ? [{ id: 1, name: 'beecodeai-' + computerId }] : [] }
      if (capture.method === 'DELETE') {
        tokenPresent = false
        return { status: 204 }
      }
      return { status: 404, body: {} }
    })
    process.env[URL_KEY] = gitea.url
    const daemon = await startFakeDaemon({ clear: notConfiguredStatus })
    setTestDaemonEndpoint(computerId, daemon.url)

    const { response, body } = await rpc('computer/giteaClear', { computerId })

    expect(response.status).toBe(200)
    expect(body).toEqual(notConfiguredStatus)
    expect(daemon.requests.map((request) => request.path)).toEqual(['/api/daemon/gitea/clear'])
    expect(gitea.requests.some((call) => call.method === 'DELETE')).toBe(true)
  })

  it('keeps the local clear and warns with the reason when the remote revoke fails', async () => {
    const gitea = await startFakeGitea((capture) => {
      if (capture.method === 'GET' && capture.path === '/api/v1/admin/users')
        return { body: [{ login: USERNAME, login_name: SUB, source_id: 7 }] }
      if (capture.method === 'GET') return { body: [{ id: 1, name: 'beecodeai-' + computerId }] }
      if (capture.method === 'DELETE') return { status: 500, body: {} }
      return { status: 404, body: {} }
    })
    process.env[URL_KEY] = gitea.url
    const daemon = await startFakeDaemon({ clear: notConfiguredStatus })
    setTestDaemonEndpoint(computerId, daemon.url)

    const { body } = await rpc('computer/giteaClear', { computerId })

    expect(body.status).toBe('not-configured')
    const warning = messages(body).find((entry) => entry.code === 'gitea_token_not_revoked')
    expect(warning?.level).toBe('warning')
    expect(warning?.message).toContain('撤销 Gitea 令牌失败')
  })

  it('does not warn when there is no token to revoke', async () => {
    const gitea = await startFakeGitea((capture) => {
      if (capture.method === 'GET' && capture.path === '/api/v1/admin/users')
        return { body: [{ login: USERNAME, login_name: SUB, source_id: 7 }] }
      if (capture.method === 'GET') return { body: [] }
      return { status: 404, body: {} }
    })
    process.env[URL_KEY] = gitea.url
    const daemon = await startFakeDaemon({ clear: notConfiguredStatus })
    setTestDaemonEndpoint(computerId, daemon.url)

    const { body } = await rpc('computer/giteaClear', { computerId })

    expect(messages(body).some((entry) => entry.code === 'gitea_token_not_revoked')).toBe(false)
    expect(gitea.requests.some((call) => call.method === 'DELETE')).toBe(false)
  })

  it('skips the remote revoke when the device did not clear its local credentials', async () => {
    const gitea = await startFakeGitea(
      giteaUsers([{ login: USERNAME, login_name: SUB, source_id: 7 }]),
    )
    process.env[URL_KEY] = gitea.url
    const blocked = {
      ...notConfiguredStatus,
      messages: [
        {
          level: 'error',
          code: 'gitea_device_not_cleared',
          message: '本机凭据未完全清除：tea 登录未删除',
        },
      ],
    }
    const daemon = await startFakeDaemon({ clear: blocked })
    setTestDaemonEndpoint(computerId, daemon.url)

    const { response, body } = await rpc('computer/giteaClear', { computerId })

    expect(response.status).toBe(200)
    expect(body).toEqual(blocked)
    expect(gitea.requests).toHaveLength(0)
    const after = await latestAuditAfter('computer/giteaClear')
    expect(after?.messages).toContain('error:gitea_device_not_cleared')
  })

  it('does not call daemon clear when the url is missing', async () => {
    delete process.env[URL_KEY]
    const daemon = await startFakeDaemon({ status: notConfiguredStatus })
    setTestDaemonEndpoint(computerId, daemon.url)

    const { response, body } = await rpc('computer/giteaClear', { computerId })

    expect(response.status).toBe(200)
    expect(messages(body)).toContainEqual(
      expect.objectContaining({ level: 'error', code: 'gitea_not_configured' }),
    )
    expect(daemon.requests.map((request) => request.path)).toEqual(['/api/daemon/gitea/status'])
  })

  it('returns a daemon RPC error when the daemon is offline', async () => {
    const gitea = await startFakeGitea(
      giteaUsers([{ login: USERNAME, login_name: SUB, source_id: 7 }]),
    )
    process.env[URL_KEY] = gitea.url
    setTestDaemonEndpoint(computerId, 'http://127.0.0.1:1')

    const { response, body } = await rpc('computer/giteaClear', { computerId })

    expect(response.status).not.toBe(200)
    expect(String(body.code ?? '')).toBeTruthy()
  })
})

describe('audit records only real fields', () => {
  it('records configure early-return with status + messages and no fake booleans', async () => {
    const gitea = await startFakeGitea(giteaUsers([]))
    process.env[URL_KEY] = gitea.url
    const daemon = await startFakeDaemon({ status: notConfiguredStatus })
    setTestDaemonEndpoint(computerId, daemon.url)
    await rpc('computer/giteaConfigure', { computerId })
    const after = await latestAuditAfter('computer/giteaConfigure')
    expect(after?.status).toBe('not-configured')
    expect(after?.messages).toContain('error:gitea_user_not_found')
    expect(after).not.toHaveProperty('teaInstalled')
    expect(after).not.toHaveProperty('teaLoginConfigured')
    expect(after).not.toHaveProperty('gitIdentityConfigured')
  })

  it('records a clear early-return (no url) audit', async () => {
    delete process.env[URL_KEY]
    const daemon = await startFakeDaemon({ status: notConfiguredStatus })
    setTestDaemonEndpoint(computerId, daemon.url)
    await rpc('computer/giteaClear', { computerId })
    const after = await latestAuditAfter('computer/giteaClear')
    expect(after?.status).toBe('not-configured')
    expect(after?.messages).toContain('error:gitea_not_configured')
    expect(after).not.toHaveProperty('tokenRevoked')
    expect(after).not.toHaveProperty('deviceCleared')
  })
})

describe('computer/giteaConfigure failures', () => {
  it('returns gitea_config_incomplete and audits when the service token is missing', async () => {
    const gitea = await startFakeGitea(
      giteaUsers([{ login: USERNAME, login_name: SUB, source_id: 7 }]),
    )
    process.env[URL_KEY] = gitea.url
    delete process.env[TOKEN_KEY]
    const daemon = await startFakeDaemon({ status: notConfiguredStatus })
    setTestDaemonEndpoint(computerId, daemon.url)

    const { response, body } = await rpc('computer/giteaConfigure', { computerId })

    expect(response.status).toBe(200)
    expect(messages(body)).toContainEqual(
      expect.objectContaining({ level: 'error', code: 'gitea_config_incomplete' }),
    )
    expect(gitea.requests).toHaveLength(0)
    const after = await latestAuditAfter('computer/giteaConfigure')
    expect(after?.messages).toContain('error:gitea_config_incomplete')
  })

  it('returns gitea_config_incomplete when the url is invalid', async () => {
    process.env[URL_KEY] = 'not a url'
    const daemon = await startFakeDaemon({ status: notConfiguredStatus })
    setTestDaemonEndpoint(computerId, daemon.url)

    const { response, body } = await rpc('computer/giteaConfigure', { computerId })

    expect(response.status).toBe(200)
    expect(messages(body)).toContainEqual(
      expect.objectContaining({ level: 'error', code: 'gitea_config_incomplete' }),
    )
    const after = await latestAuditAfter('computer/giteaConfigure')
    expect(after?.messages).toContain('error:gitea_config_incomplete')
  })

  it('returns gitea_token_create_failed when token creation fails', async () => {
    const gitea = await startFakeGitea((capture) => {
      if (capture.method === 'GET' && capture.path === '/api/v1/admin/users')
        return { body: [{ login: USERNAME, login_name: SUB, source_id: 7 }] }
      if (capture.method === 'GET') return { body: [] }
      return { status: 500, body: {} }
    })
    process.env[URL_KEY] = gitea.url
    const daemon = await startFakeDaemon({ status: notConfiguredStatus })
    setTestDaemonEndpoint(computerId, daemon.url)

    const { response, body } = await rpc('computer/giteaConfigure', { computerId })

    expect(response.status).toBe(200)
    expect(messages(body)).toContainEqual(
      expect.objectContaining({ level: 'error', code: 'gitea_token_create_failed' }),
    )
    const after = await latestAuditAfter('computer/giteaConfigure')
    expect(after?.messages).toContain('error:gitea_token_create_failed')
  })

  it('returns a daemon RPC error when the daemon is offline', async () => {
    const gitea = await startFakeGitea(
      giteaUsers([{ login: USERNAME, login_name: SUB, source_id: 7 }]),
    )
    process.env[URL_KEY] = gitea.url
    setTestDaemonEndpoint(computerId, 'http://127.0.0.1:1')

    const { response, body } = await rpc('computer/giteaConfigure', { computerId })

    expect(response.status).not.toBe(200)
    expect(String(body.code ?? '')).toBeTruthy()
  })
})

describe('computer/giteaClear extra failures', () => {
  it('warns with the missing-service-token reason when the token cannot be revoked', async () => {
    const gitea = await startFakeGitea(
      giteaUsers([{ login: USERNAME, login_name: SUB, source_id: 7 }]),
    )
    process.env[URL_KEY] = gitea.url
    delete process.env[TOKEN_KEY]
    const daemon = await startFakeDaemon({ clear: notConfiguredStatus })
    setTestDaemonEndpoint(computerId, daemon.url)

    const { body } = await rpc('computer/giteaClear', { computerId })

    const warning = messages(body).find((entry) => entry.code === 'gitea_token_not_revoked')
    expect(warning?.message).toContain('缺少服务令牌')
  })

  it('returns gitea_config_incomplete and skips daemon clear when the url is invalid', async () => {
    process.env[URL_KEY] = 'not a url'
    const daemon = await startFakeDaemon({ status: notConfiguredStatus })
    setTestDaemonEndpoint(computerId, daemon.url)

    const { response, body } = await rpc('computer/giteaClear', { computerId })

    expect(response.status).toBe(200)
    expect(messages(body)).toContainEqual(
      expect.objectContaining({ level: 'error', code: 'gitea_config_incomplete' }),
    )
    expect(daemon.requests.map((request) => request.path)).toEqual(['/api/daemon/gitea/status'])
    const after = await latestAuditAfter('computer/giteaClear')
    expect(after?.messages).toContain('error:gitea_config_incomplete')
  })

  it('does not warn when the Gitea user does not exist', async () => {
    const gitea = await startFakeGitea((capture) => {
      if (capture.method === 'GET' && capture.path === '/api/v1/admin/users') return { body: [] }
      return { status: 404, body: {} }
    })
    process.env[URL_KEY] = gitea.url
    const daemon = await startFakeDaemon({ clear: notConfiguredStatus })
    setTestDaemonEndpoint(computerId, daemon.url)

    const { body } = await rpc('computer/giteaClear', { computerId })

    expect(messages(body).some((entry) => entry.code === 'gitea_token_not_revoked')).toBe(false)
  })
})

describe('computer/giteaConfigure 预算', () => {
  it('不再有 120s 例外：慢 Daemon 按共享预算返回 DaemonTimeout', async () => {
    const gitea = await startFakeGitea(
      giteaUsers([{ login: USERNAME, login_name: SUB, source_id: 7 }]),
    )
    process.env[URL_KEY] = gitea.url
    const daemon = await startFakeDaemon({
      status: notConfiguredStatus,
      configure: configuringStatus,
      delayMs: 600,
      // 只延迟 configure：先置的 gitea/status 必须正常返回，否则超时的是它、不是 configure。
      delayPath: '/api/daemon/gitea/configure',
    })
    setTestDaemonEndpoint(computerId, daemon.url)

    // 另起一个全局预算 500ms 的 center：旧实现有 120s 例外会成功，现在必须回 504。
    const deps = createServerDependencies(target.database, {
      daemonTransport: createTestDaemonTransport(target.database),
      publicUrl: 'https://center.example.test',
      attachmentDir,
      daemonTimeoutMs: 500,
    })
    const app = buildApp({ deps, router: createRouter() })
    const slowCenter = createServer(toNodeHandler(app, deps))
    servers.push(slowCenter)
    await new Promise<void>((resolve) => slowCenter.listen(0, '127.0.0.1', resolve))
    const address = slowCenter.address()
    if (!address || typeof address === 'string') throw new Error('missing address')

    const response = await fetch(`http://127.0.0.1:${address.port}/api/computer/giteaConfigure`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-request-id': 'gitea-budget-1',
        ...humanHeaders(superToken),
      },
      body: JSON.stringify({ computerId }),
    })

    // 先置 status 正常返回，随后 configure 真的发出并吃满共享预算才超时。
    expect(daemon.requests.some((request) => request.path === '/api/daemon/gitea/status')).toBe(
      true,
    )
    expect(daemon.requests.some((request) => request.path === '/api/daemon/gitea/configure')).toBe(
      true,
    )
    expect(response.status).toBe(504)
  }, 30000)
})
