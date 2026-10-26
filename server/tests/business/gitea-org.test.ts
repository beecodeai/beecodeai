import { mkdirSync, rmSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { buildApp } from '../../src/app-builder.js'
import { createServerDependencies } from '../../src/dependencies.js'
import { toNodeHandler } from '../../src/http-bridge.js'
import { createRouter } from '../../src/router-setup.js'
import { createTestDaemonTransport } from '../fixtures/daemon-transport.js'
import { humanHeaders, seedHumanSession } from '../fixtures/human-session.js'
import { type OpenTestDatabase, openTestDatabase } from '../fixtures/postgres.js'

const KEYS = {
  url: 'BEECODEAI_SERVER_GITEA_URL',
  token: 'BEECODEAI_SERVER_GITEA_SERVICE_TOKEN',
  org: 'BEECODEAI_SERVER_GITEA_ORG',
} as const

const SERVICE_TOKEN = 'gitea-service-token-org123'

type FakeResponse = { status?: number; body?: string }

type FakeRequest = { method: string; path: string; authorization?: string; body: string }

let center: Server
let base: string
let target: OpenTestDatabase
let superToken: string
let memberToken: string
const giteaServers: Server[] = []
const savedEnv = new Map<string, string | undefined>()
const attachmentDir = join(process.cwd(), '..', 'tmp', 'gitea-org-attachments')

function setConfigEnv(
  overrides: Partial<Record<keyof typeof KEYS, string | undefined>> = {},
): void {
  const values: Record<keyof typeof KEYS, string | undefined> = {
    url: 'http://127.0.0.1:1',
    token: SERVICE_TOKEN,
    org: 'beecodeai',
    ...overrides,
  }
  for (const key of Object.keys(KEYS) as Array<keyof typeof KEYS>) {
    const value = values[key]
    const envKey = KEYS[key]
    if (value === undefined) delete process.env[envKey]
    else process.env[envKey] = value
  }
}

async function startFakeGitea(
  respond: (request: FakeRequest) => FakeResponse,
): Promise<{ url: string; requests: FakeRequest[] }> {
  const requests: FakeRequest[] = []
  const server = createServer((req, res) => {
    const chunks: Buffer[] = []
    req.on('data', (chunk: Buffer) => chunks.push(chunk))
    req.on('end', () => {
      const request: FakeRequest = {
        method: req.method ?? 'GET',
        path: new URL(req.url ?? '/', 'http://127.0.0.1').pathname,
        authorization: req.headers.authorization,
        body: Buffer.concat(chunks).toString('utf8'),
      }
      requests.push(request)
      const result = respond(request)
      res.statusCode = result.status ?? 200
      res.setHeader('content-type', 'application/json')
      res.end(result.body ?? '{}')
    })
  })
  giteaServers.push(server)
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('missing address')
  return { url: `http://127.0.0.1:${address.port}`, requests }
}

async function closeLastGitea(): Promise<void> {
  const server = giteaServers.pop()
  if (server) {
    server.closeAllConnections()
    await new Promise<void>((resolve) => server.close(() => resolve()))
  }
}

function userBody(isAdmin = true): string {
  return JSON.stringify({ login: 'admin', is_admin: isAdmin })
}

/** 默认路由：管理员 /user 200 + 组织按 orgStatus 定制；POST 由用例覆盖。 */
function giteaResponder(org: 'exists' | 'missing' | 'forbidden' = 'exists') {
  return (request: FakeRequest): FakeResponse => {
    if (request.path === '/api/v1/user') return { body: userBody() }
    if (request.path === '/api/v1/orgs') return { status: 201, body: '{"id":62}' }
    if (request.path.startsWith('/api/v1/orgs/')) {
      if (org === 'exists') return { body: '{"id":61,"visibility":"private"}' }
      if (org === 'missing') return { status: 404 }
      return { status: 403, body: '{"message":"forbidden"}' }
    }
    return { status: 404 }
  }
}

async function rpc(
  method: string,
  params: unknown = {},
  headers: Record<string, string> = humanHeaders(superToken),
): Promise<{ response: Response; body: Record<string, unknown> }> {
  const response = await fetch(`${base}/api/${method}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify(params),
  })
  return { response, body: (await response.json()) as Record<string, unknown> }
}

beforeEach(async () => {
  mkdirSync(attachmentDir, { recursive: true })
  target = await openTestDatabase('gitea_org')
  superToken = await seedHumanSession(target.database, 'gitea-org-super', { isSuperAdmin: true })
  memberToken = await seedHumanSession(target.database, 'gitea-org-member')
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
  base = `http://127.0.0.1:${address.port}`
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

describe('gitea/orgStatus', () => {
  it('uses the default org when BEECODEAI_SERVER_GITEA_ORG is not set', async () => {
    const gitea = await startFakeGitea(giteaResponder('exists'))
    setConfigEnv({ url: gitea.url, org: undefined })

    const { response, body } = await rpc('gitea/orgStatus')

    expect(response.status).toBe(200)
    expect(body).toMatchObject({
      orgName: 'beecodeai',
      state: 'ready',
      reason: null,
      code: null,
    })
    expect(gitea.requests.map((request) => request.path)).toEqual([
      '/api/v1/user',
      '/api/v1/orgs/beecodeai',
    ])
  })

  it('uses BEECODEAI_SERVER_GITEA_ORG when it is set', async () => {
    const gitea = await startFakeGitea(giteaResponder('exists'))
    setConfigEnv({ url: gitea.url, org: 'acceptance-org' })

    const { body } = await rpc('gitea/orgStatus')

    expect(body).toMatchObject({ orgName: 'acceptance-org', state: 'ready' })
    expect(gitea.requests.map((request) => request.path)).toEqual([
      '/api/v1/user',
      '/api/v1/orgs/acceptance-org',
    ])
  })

  it('reports not-configured without calling Gitea when the Gitea URL is missing', async () => {
    setConfigEnv({ url: undefined })
    const gitea = await startFakeGitea(giteaResponder())

    const { response, body } = await rpc('gitea/orgStatus')

    expect(response.status).toBe(200)
    expect(body).toMatchObject({
      orgName: 'beecodeai',
      state: 'not-configured',
      reason: 'missing-config',
      code: 'gitea_not_configured',
      missing: ['Gitea 地址'],
    })
    expect(gitea.requests).toEqual([])
  })

  it('reports config-invalid for a subpath URL without calling Gitea', async () => {
    setConfigEnv({ url: 'http://gitea.test:13300/gitea' })
    const gitea = await startFakeGitea(giteaResponder())

    const { body } = await rpc('gitea/orgStatus')

    expect(body).toMatchObject({
      state: 'config-invalid',
      reason: 'invalid-url',
      code: 'gitea_config_incomplete',
    })
    expect(gitea.requests).toEqual([])
  })

  it('reports ready when the org exists and the token is a site admin', async () => {
    const gitea = await startFakeGitea(giteaResponder('exists'))
    setConfigEnv({ url: gitea.url })

    const { body } = await rpc('gitea/orgStatus')

    expect(body).toMatchObject({ orgName: 'beecodeai', state: 'ready', reason: null, code: null })
    expect(gitea.requests.map((request) => request.path)).toEqual([
      '/api/v1/user',
      '/api/v1/orgs/beecodeai',
    ])
    expect(gitea.requests[0]?.authorization).toBe(`token ${SERVICE_TOKEN}`)
  })

  it('reports org-missing', async () => {
    const gitea = await startFakeGitea(giteaResponder('missing'))
    setConfigEnv({ url: gitea.url })

    const { body } = await rpc('gitea/orgStatus')
    expect(body).toMatchObject({ state: 'org-missing', reason: null, code: null })
  })

  it('maps /user 401 to token-rejected', async () => {
    const gitea = await startFakeGitea(() => ({ status: 401 }))
    setConfigEnv({ url: gitea.url })

    const { body } = await rpc('gitea/orgStatus')
    expect(body).toMatchObject({
      state: 'no-permission',
      reason: 'token-rejected',
      code: 'gitea_service_token_invalid',
    })
  })

  it('maps a non-admin token to not-admin', async () => {
    const gitea = await startFakeGitea(() => ({ body: userBody(false) }))
    setConfigEnv({ url: gitea.url })

    const { body } = await rpc('gitea/orgStatus')
    expect(body).toMatchObject({ state: 'no-permission', reason: 'not-admin' })
  })

  it('treats {} as not Gitea instead of a token problem', async () => {
    const gitea = await startFakeGitea(() => ({ body: '{}' }))
    setConfigEnv({ url: gitea.url })

    const { body } = await rpc('gitea/orgStatus')
    expect(body).toMatchObject({ state: 'unreachable', reason: 'not-gitea' })
  })

  it('maps /orgs 403 to org-scope', async () => {
    const gitea = await startFakeGitea(giteaResponder('forbidden'))
    setConfigEnv({ url: gitea.url })

    const { body } = await rpc('gitea/orgStatus')
    expect(body).toMatchObject({
      state: 'no-permission',
      reason: 'org-scope',
      code: 'gitea_org_no_permission',
    })
  })

  it('maps /user 404 to http-error and keeps the status in detail only', async () => {
    const gitea = await startFakeGitea(() => ({ status: 404 }))
    setConfigEnv({ url: gitea.url })

    const { body } = await rpc('gitea/orgStatus')
    expect(body).toMatchObject({ state: 'unreachable', reason: 'http-error' })
    expect(String(body.detail)).toContain('HTTP 404')
  })

  it('fails within ~5s when Gitea is unreachable', async () => {
    const gitea = await startFakeGitea(giteaResponder())
    const url = gitea.url
    await closeLastGitea()
    setConfigEnv({ url })

    const started = Date.now()
    const { body } = await rpc('gitea/orgStatus')
    expect(body).toMatchObject({ state: 'unreachable', reason: 'unreachable' })
    expect(Date.now() - started).toBeLessThan(5_000)
  })

  it('denies members', async () => {
    const { response } = await rpc('gitea/orgStatus', {}, humanHeaders(memberToken))
    expect(response.status).toBe(403)
  })
})

describe('gitea/ensureOrg', () => {
  it('creates a private org and returns created:true', async () => {
    const gitea = await startFakeGitea(giteaResponder('missing'))
    setConfigEnv({ url: gitea.url })

    const { response, body } = await rpc('gitea/ensureOrg')

    expect(response.status).toBe(200)
    expect(body).toMatchObject({
      orgName: 'beecodeai',
      state: 'ready',
      reason: null,
      created: true,
    })
    const post = gitea.requests.find((request) => request.method === 'POST')
    expect(post?.path).toBe('/api/v1/orgs')
    expect(post?.authorization).toBe(`token ${SERVICE_TOKEN}`)
    expect(JSON.parse(post?.body ?? '{}')).toEqual({
      username: 'beecodeai',
      visibility: 'private',
    })
  })

  it('does not POST when the org already exists', async () => {
    const gitea = await startFakeGitea(giteaResponder('exists'))
    setConfigEnv({ url: gitea.url })

    const { body } = await rpc('gitea/ensureOrg')

    expect(body).toMatchObject({ state: 'ready', created: false })
    expect(gitea.requests.filter((request) => request.method === 'POST')).toEqual([])
  })

  it('never POSTs with a non-admin token', async () => {
    const gitea = await startFakeGitea(() => ({ body: userBody(false) }))
    setConfigEnv({ url: gitea.url })

    const { response, body } = await rpc('gitea/ensureOrg')

    expect(body.code).toBe('gitea_service_token_invalid')
    expect(response.status).toBe(401)
    expect(gitea.requests.filter((request) => request.method === 'POST')).toEqual([])
  })

  it('maps POST 403 to gitea_org_no_permission', async () => {
    const gitea = await startFakeGitea((request) => {
      if (request.path === '/api/v1/user') return { body: userBody() }
      if (request.method === 'POST') return { status: 403 }
      return { status: 404 }
    })
    setConfigEnv({ url: gitea.url })

    const { response, body } = await rpc('gitea/ensureOrg')

    expect(response.status).toBe(403)
    expect(body.code).toBe('gitea_org_no_permission')
    const posts = gitea.requests.filter((request) => request.method === 'POST')
    expect(posts).toHaveLength(1)
    expect(posts[0]?.path).toBe('/api/v1/orgs')
  })

  it('maps 422 with a confirmed 404 to gitea_org_name_taken', async () => {
    const gitea = await startFakeGitea((request) => {
      if (request.path === '/api/v1/user') return { body: userBody() }
      if (request.method === 'POST')
        return { status: 422, body: '{"message":"user already exists"}' }
      return { status: 404 }
    })
    setConfigEnv({ url: gitea.url })

    const { response, body } = await rpc('gitea/ensureOrg')

    expect(response.status).toBe(409)
    expect(body.code).toBe('gitea_org_name_taken')
  })

  it('converges to ready when a concurrent request created the org', async () => {
    let getCount = 0
    const gitea = await startFakeGitea((request) => {
      if (request.path === '/api/v1/user') return { body: userBody() }
      if (request.method === 'POST') return { status: 422 }
      getCount += 1
      return getCount === 1 ? { status: 404 } : { body: '{"id":61}' }
    })
    setConfigEnv({ url: gitea.url })

    const { body } = await rpc('gitea/ensureOrg')

    expect(body).toMatchObject({ state: 'ready', created: false })
  })

  it('fails with gitea_unreachable when Gitea is down', async () => {
    const gitea = await startFakeGitea(giteaResponder())
    const url = gitea.url
    await closeLastGitea()
    setConfigEnv({ url })

    const { response, body } = await rpc('gitea/ensureOrg')
    expect(response.status).toBe(503)
    expect(body.code).toBe('gitea_unreachable')
  })

  it('denies members', async () => {
    const { response } = await rpc('gitea/ensureOrg', {}, humanHeaders(memberToken))
    expect(response.status).toBe(403)
  })
})
