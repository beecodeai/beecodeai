import { mkdirSync, rmSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { buildApp } from '../../src/app-builder.js'
import { serverConfigs } from '../../src/db/schema.js'
import { createServerDependencies } from '../../src/dependencies.js'
import { toNodeHandler } from '../../src/http-bridge.js'
import { createRouter } from '../../src/router-setup.js'
import { createTestDaemonTransport } from '../fixtures/daemon-transport.js'
import { humanHeaders, seedHumanSession } from '../fixtures/human-session.js'
import { type OpenTestDatabase, openTestDatabase } from '../fixtures/postgres.js'

const KEYS = {
  url: 'BEECODEAI_SERVER_GITEA_URL',
  token: 'BEECODEAI_SERVER_GITEA_SERVICE_TOKEN',
  source: 'BEECODEAI_SERVER_GITEA_SSO_SOURCE_NAME',
  clientId: 'BEECODEAI_SERVER_OIDC_CLIENT_ID',
  clientSecret: 'BEECODEAI_SERVER_OIDC_CLIENT_SECRET',
} as const

const TOKEN = 'gitea-service-token-abc123'

type FakeResponse = { status?: number; body?: string; contentType?: string }

let center: Server
let base: string
let target: OpenTestDatabase
let superToken: string
let memberToken: string
const giteaServers: Server[] = []
const savedEnv = new Map<string, string | undefined>()
const attachmentDir = join(process.cwd(), '..', 'tmp', 'gitea-connection-attachments')

function setConfigEnv(overrides: Partial<Record<keyof typeof KEYS, string>> = {}): void {
  process.env[KEYS.url] = overrides.url ?? 'http://127.0.0.1:1'
  process.env[KEYS.token] = overrides.token ?? TOKEN
  process.env[KEYS.source] = overrides.source ?? 'beecodeai'
  process.env[KEYS.clientId] = overrides.clientId ?? 'client-id'
  process.env[KEYS.clientSecret] = overrides.clientSecret ?? 'client-secret'
}

function giteaOk(path: string): FakeResponse {
  if (path === '/api/v1/version') return { body: JSON.stringify({ version: '1.27.3' }) }
  if (path === '/api/v1/user') return { body: JSON.stringify({ login: 'admin', is_admin: true }) }
  return { status: 404 }
}

async function startFakeGitea(
  respond: (path: string) => FakeResponse,
): Promise<{ url: string; requests: Array<{ path: string; authorization: string | undefined }> }> {
  const requests: Array<{ path: string; authorization: string | undefined }> = []
  const server = createServer((req, res) => {
    const path = new URL(req.url ?? '/', 'http://127.0.0.1').pathname
    requests.push({ path, authorization: req.headers.authorization })
    const result = respond(path)
    res.statusCode = result.status ?? 200
    res.setHeader('content-type', result.contentType ?? 'application/json')
    res.end(result.body ?? '{}')
  })
  giteaServers.push(server)
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('missing address')
  return { url: 'http://127.0.0.1:' + address.port, requests }
}

async function closeLastGitea(): Promise<void> {
  const server = giteaServers.pop()
  if (server) await new Promise<void>((resolve) => server.close(() => resolve()))
}

async function rpc(
  method: string,
  params: unknown = {},
  headers: Record<string, string> = humanHeaders(superToken),
): Promise<{ response: Response; body: Record<string, unknown> }> {
  const response = await fetch(base + '/api/' + method, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify(params),
  })
  return { response, body: (await response.json()) as Record<string, unknown> }
}

beforeEach(async () => {
  mkdirSync(attachmentDir, { recursive: true })
  target = await openTestDatabase('gitea_connection')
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
  for (const key of Object.values(KEYS)) savedEnv.set(key, process.env[key])
  setConfigEnv()
})

afterEach(async () => {
  await new Promise<void>((resolve) => center.close(() => resolve()))
  while (giteaServers.length > 0) await closeLastGitea()
  await target.cleanup()
  rmSync(attachmentDir, { recursive: true, force: true })
  for (const [key, value] of savedEnv) {
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
  savedEnv.clear()
})

describe('gitea/testConnection', () => {
  it('returns the Gitea version and authenticates with the token header', async () => {
    const gitea = await startFakeGitea(giteaOk)
    setConfigEnv({ url: gitea.url })

    const { response, body } = await rpc('gitea/testConnection')

    expect(response.status).toBe(200)
    expect(body).toEqual({ version: '1.27.3' })
    expect(gitea.requests).toEqual([
      { path: '/api/v1/version', authorization: 'token ' + TOKEN },
      { path: '/api/v1/user', authorization: 'token ' + TOKEN },
    ])
    expect(JSON.stringify(body)).not.toContain(TOKEN)
  })

  it('lists every truly missing key with Chinese labels and never reports the default client id', async () => {
    delete process.env[KEYS.token]
    delete process.env[KEYS.clientId]
    delete process.env[KEYS.clientSecret]

    const { response, body } = await rpc('gitea/testConnection')

    expect(response.status).toBe(400)
    expect(body.code).toBe('gitea_config_incomplete')
    expect(String(body.message)).toContain('服务令牌')
    expect(String(body.message)).toContain('OIDC 客户端密钥')
    expect(String(body.message)).not.toContain('OIDC 客户端 ID')
    expect(String(body.message)).not.toContain('BEECODEAI_SERVER')
  })

  it('uses the default client id when none is configured', async () => {
    const gitea = await startFakeGitea(giteaOk)
    setConfigEnv({ url: gitea.url })
    delete process.env[KEYS.clientId]

    const { response, body } = await rpc('gitea/testConnection')

    expect(response.status).toBe(200)
    expect(body).toEqual({ version: '1.27.3' })
  })

  it('rejects a subpath Gitea URL before any outbound call', async () => {
    const gitea = await startFakeGitea(giteaOk)
    setConfigEnv({ url: gitea.url + '/gitea' })

    const { response, body } = await rpc('gitea/testConnection')

    expect(response.status).toBe(400)
    expect(body.code).toBe('gitea_config_incomplete')
    expect(String(body.message)).toContain('子路径')
    expect(gitea.requests).toEqual([])
  })

  it('maps an unreachable address to gitea_unreachable', async () => {
    const gitea = await startFakeGitea(giteaOk)
    const url = gitea.url
    await closeLastGitea()
    setConfigEnv({ url })

    const { response, body } = await rpc('gitea/testConnection')

    expect(response.status).toBe(503)
    expect(body.code).toBe('gitea_unreachable')
    expect(String(body.message)).toContain('连接 Gitea')
  })

  it('maps a 200 but non-Gitea version response to gitea_unreachable', async () => {
    const gitea = await startFakeGitea(() => ({
      body: '<html>hello</html>',
      contentType: 'text/html',
    }))
    setConfigEnv({ url: gitea.url })

    const { response, body } = await rpc('gitea/testConnection')

    expect(response.status).toBe(503)
    expect(body.code).toBe('gitea_unreachable')
    expect(String(body.message)).toContain('不是 Gitea')
  })

  it('maps a 200 empty JSON version response to gitea_unreachable', async () => {
    const gitea = await startFakeGitea(() => ({ body: '{}' }))
    setConfigEnv({ url: gitea.url })

    const { response, body } = await rpc('gitea/testConnection')

    expect(response.status).toBe(503)
    expect(body.code).toBe('gitea_unreachable')
    expect(String(body.message)).toContain('不是 Gitea')
  })

  it('maps /version 401 to gitea_service_token_invalid (Gitea checks the token even on public endpoints)', async () => {
    const gitea = await startFakeGitea(() => ({
      status: 401,
      body: JSON.stringify({ message: 'invalid username, password or token' }),
    }))
    setConfigEnv({ url: gitea.url })

    const { response, body } = await rpc('gitea/testConnection')

    expect(response.status).toBe(401)
    expect(body.code).toBe('gitea_service_token_invalid')
  })

  it('maps /user 401 to gitea_service_token_invalid', async () => {
    const gitea = await startFakeGitea((path) =>
      path === '/api/v1/version'
        ? { body: JSON.stringify({ version: '1.27.3' }) }
        : { status: 401, body: JSON.stringify({ message: 'Unauthorized' }) },
    )
    setConfigEnv({ url: gitea.url })

    const { response, body } = await rpc('gitea/testConnection')

    expect(response.status).toBe(401)
    expect(body.code).toBe('gitea_service_token_invalid')
  })

  it('maps a non-admin user to gitea_service_token_invalid', async () => {
    const gitea = await startFakeGitea((path) =>
      path === '/api/v1/version'
        ? { body: JSON.stringify({ version: '1.27.3' }) }
        : { body: JSON.stringify({ login: 'member', is_admin: false }) },
    )
    setConfigEnv({ url: gitea.url })

    const { response, body } = await rpc('gitea/testConnection')

    expect(response.status).toBe(401)
    expect(body.code).toBe('gitea_service_token_invalid')
    expect(String(body.message)).toContain('管理员')
  })

  it('denies members', async () => {
    const { response } = await rpc('gitea/testConnection', {}, humanHeaders(memberToken))
    expect(response.status).toBe(403)
  })
})

describe('serverConfig/update Gitea URL validation', () => {
  it('rejects a subpath GITEA_URL before writing', async () => {
    const { response, body } = await rpc('serverConfig/update', {
      entries: [{ key: KEYS.url, value: 'http://gitea.test/gitea' }],
    })

    expect(response.status).toBe(400)
    expect(body.code).toBe('gitea_config_incomplete')
    const rows = await target.database.orm.select().from(serverConfigs)
    expect(rows).toEqual([])
  })

  it('still allows clearing an existing GITEA_URL', async () => {
    const write = await rpc('serverConfig/update', {
      entries: [{ key: KEYS.url, value: 'http://gitea.test:13300' }],
    })
    expect(write.response.status).toBe(200)

    const clear = await rpc('serverConfig/update', {
      entries: [{ key: KEYS.url, clear: true }],
    })
    expect(clear.response.status).toBe(200)
  })
})
