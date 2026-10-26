import { createServer, type Server } from 'node:http'
import { afterEach, describe, expect, it } from 'vitest'
import type { GiteaOrgConfigRead } from '../../src/gitea-config.js'
import {
  ensureGiteaOrg,
  GiteaOrgError,
  type GiteaOrgProbe,
  type GiteaOrgStatus,
  mapGiteaOrgProbe,
  probeGiteaOrg,
} from '../../src/gitea-org.js'

function config(overrides: Partial<GiteaOrgConfigRead> = {}): GiteaOrgConfigRead {
  return {
    orgName: 'beecodeai',
    giteaUrl: 'http://gitea.test:13300',
    serviceToken: 'service-token',
    missing: [],
    ...overrides,
  }
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  })
}

function user(login = 'admin', isAdmin = true): Response {
  return json({ login, is_admin: isAdmin })
}

type Call = { url: string; init?: RequestInit }

function queueFetch(responses: Array<Response | Error>): {
  fetchImpl: typeof fetch
  calls: Call[]
} {
  const calls: Call[] = []
  let index = 0
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(input), init })
    const next = responses[index]
    index += 1
    if (!next) throw new Error(`unexpected fetch: ${String(input)}`)
    if (next instanceof Error) throw next
    return next
  }) as typeof fetch
  return { fetchImpl, calls }
}

const servers: Server[] = []
afterEach(async () => {
  while (servers.length > 0) {
    const server = servers.pop()
    if (!server) continue
    server.closeAllConnections()
    await new Promise<void>((resolve) => server.close(() => resolve()))
  }
})

describe('mapGiteaOrgProbe', () => {
  const rows: Array<{
    probe: GiteaOrgProbe
    config?: Partial<GiteaOrgConfigRead>
    expect: Partial<GiteaOrgStatus>
  }> = [
    {
      probe: { kind: 'config-missing' },
      config: { missing: ['归属组织'] },
      expect: {
        state: 'not-configured',
        reason: 'missing-config',
        code: 'gitea_not_configured',
        missing: ['归属组织'],
      },
    },
    {
      probe: { kind: 'invalid-url', message: 'Gitea 地址不能包含子路径，只填到域名和端口' },
      expect: { state: 'config-invalid', reason: 'invalid-url', code: 'gitea_config_incomplete' },
    },
    {
      probe: { kind: 'unreachable', message: '连接失败或超时（5s）' },
      expect: { state: 'unreachable', reason: 'unreachable', code: 'gitea_unreachable' },
    },
    {
      probe: { kind: 'not-gitea' },
      expect: { state: 'unreachable', reason: 'not-gitea', code: 'gitea_unreachable' },
    },
    {
      probe: { kind: 'http-error', endpoint: 'user', status: 502 },
      expect: { state: 'unreachable', reason: 'http-error', code: 'gitea_unreachable' },
    },
    {
      probe: { kind: 'token-rejected', endpoint: 'user', status: 401 },
      expect: {
        state: 'no-permission',
        reason: 'token-rejected',
        code: 'gitea_service_token_invalid',
      },
    },
    {
      probe: { kind: 'token-rejected', endpoint: 'org', status: 401 },
      expect: {
        state: 'no-permission',
        reason: 'token-rejected',
        code: 'gitea_service_token_invalid',
      },
    },
    {
      probe: { kind: 'not-admin' },
      expect: { state: 'no-permission', reason: 'not-admin', code: 'gitea_service_token_invalid' },
    },
    {
      probe: { kind: 'org-scope', status: 403 },
      expect: { state: 'no-permission', reason: 'org-scope', code: 'gitea_org_no_permission' },
    },
    { probe: { kind: 'org-exists' }, expect: { state: 'ready', reason: null, code: null } },
    { probe: { kind: 'org-missing' }, expect: { state: 'org-missing', reason: null, code: null } },
  ]

  for (const row of rows) {
    it(`maps ${row.probe.kind}${'endpoint' in row.probe ? `/${row.probe.endpoint}` : ''} to ${row.expect.state}`, () => {
      const status = mapGiteaOrgProbe(config(row.config), row.probe)
      expect(status).toMatchObject(row.expect)
      expect(status.orgName).toBe('beecodeai')
    })
  }

  it('keeps HTTP status and required scope in detail only', () => {
    const forbidden = mapGiteaOrgProbe(config(), { kind: 'org-scope', status: 403 })
    expect(forbidden.detail).toContain('HTTP 403')
    expect(forbidden.detail).toContain('read:organization')
    expect(forbidden.state).toBe('no-permission')

    const wrongPath = mapGiteaOrgProbe(config(), {
      kind: 'http-error',
      endpoint: 'org',
      status: 404,
    })
    expect(wrongPath.detail).toBe('GET /api/v1/orgs/beecodeai 返回 HTTP 404')
  })

  it('reports the configured org name even when other config is missing', () => {
    const status = mapGiteaOrgProbe(config({ missing: ['服务令牌'] }), { kind: 'config-missing' })
    expect(status.orgName).toBe('beecodeai')
    expect(status.missing).toEqual(['服务令牌'])
    expect(status.detail).toBe('缺少「服务令牌」')
  })

  it('returns null org name when the org itself is not configured', () => {
    const status = mapGiteaOrgProbe(config({ orgName: '', missing: ['归属组织'] }), {
      kind: 'config-missing',
    })
    expect(status.orgName).toBeNull()
  })
})

describe('probeGiteaOrg', () => {
  it('does not call Gitea when config is missing', async () => {
    const { fetchImpl, calls } = queueFetch([])
    const status = await probeGiteaOrg(config({ orgName: '', missing: ['归属组织'] }), {
      fetchImpl,
    })
    expect(status.state).toBe('not-configured')
    expect(calls).toEqual([])
  })

  it('does not call Gitea when the URL is invalid', async () => {
    const { fetchImpl, calls } = queueFetch([])
    const status = await probeGiteaOrg(config({ giteaUrl: 'http://gitea.test/sub' }), {
      fetchImpl,
    })
    expect(status.state).toBe('config-invalid')
    expect(status.reason).toBe('invalid-url')
    expect(calls).toEqual([])
  })

  it('reports ready only when the org exists and the token is a site admin', async () => {
    const { fetchImpl, calls } = queueFetch([user(), json({ id: 61, visibility: 'private' })])
    const status = await probeGiteaOrg(config(), { fetchImpl })
    expect(status).toMatchObject({ state: 'ready', reason: null, code: null, detail: null })
    expect(calls.map((call) => call.url)).toEqual([
      'http://gitea.test:13300/api/v1/user',
      'http://gitea.test:13300/api/v1/orgs/beecodeai',
    ])
    expect(calls[0]?.init?.headers).toMatchObject({ authorization: 'token service-token' })
  })

  it('treats {} as not Gitea instead of a token problem', async () => {
    const { fetchImpl } = queueFetch([json({})])
    const status = await probeGiteaOrg(config(), { fetchImpl })
    expect(status.reason).toBe('not-gitea')
    expect(status.code).toBe('gitea_unreachable')
  })

  it('treats {login} without boolean is_admin as not Gitea', async () => {
    const { fetchImpl } = queueFetch([json({ login: 'x' })])
    const status = await probeGiteaOrg(config(), { fetchImpl })
    expect(status.reason).toBe('not-gitea')
  })

  it('treats a non-admin token as no-permission', async () => {
    const { fetchImpl } = queueFetch([user('member', false)])
    const status = await probeGiteaOrg(config(), { fetchImpl })
    expect(status).toMatchObject({ state: 'no-permission', reason: 'not-admin' })
  })

  it('maps /user 401 to token-rejected', async () => {
    const { fetchImpl } = queueFetch([json({ message: 'Unauthorized' }, 401)])
    const status = await probeGiteaOrg(config(), { fetchImpl })
    expect(status).toMatchObject({ state: 'no-permission', reason: 'token-rejected' })
  })

  it('maps /user 404 to http-error (wrong address, retrying will not help)', async () => {
    const { fetchImpl } = queueFetch([json({ message: 'not found' }, 404)])
    const status = await probeGiteaOrg(config(), { fetchImpl })
    expect(status).toMatchObject({ state: 'unreachable', reason: 'http-error' })
    expect(status.detail).toBe('GET /api/v1/user 返回 HTTP 404')
  })

  it('maps /orgs 404 to org-missing and /orgs 403 to org-scope', async () => {
    const missing = queueFetch([user(), json({ message: 'not found' }, 404)])
    expect(await probeGiteaOrg(config(), { fetchImpl: missing.fetchImpl })).toMatchObject({
      state: 'org-missing',
    })

    const forbidden = queueFetch([user(), json({ message: 'forbidden' }, 403)])
    expect(await probeGiteaOrg(config(), { fetchImpl: forbidden.fetchImpl })).toMatchObject({
      state: 'no-permission',
      reason: 'org-scope',
      code: 'gitea_org_no_permission',
    })
  })

  it('maps network failures to unreachable', async () => {
    const { fetchImpl } = queueFetch([new Error('ECONNREFUSED')])
    const status = await probeGiteaOrg(config(), { fetchImpl })
    expect(status).toMatchObject({ state: 'unreachable', reason: 'unreachable' })
    expect(status.detail).toBe('连接失败或超时（5s）')
  })

  it('returns within the shared deadline when Gitea accepts but never responds', async () => {
    const server = createServer(() => {
      // 接受连接但永不响应
    })
    servers.push(server)
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const address = server.address()
    if (!address || typeof address === 'string') throw new Error('missing address')
    const started = Date.now()
    const status = await probeGiteaOrg(config({ giteaUrl: `http://127.0.0.1:${address.port}` }), {
      timeoutMs: 150,
    })
    expect(status.state).toBe('unreachable')
    expect(Date.now() - started).toBeLessThan(1_000)
  })
})

describe('ensureGiteaOrg', () => {
  it('creates a private org and reports created:true', async () => {
    const { fetchImpl, calls } = queueFetch([user(), json({}, 404), json({ id: 62 }, 201)])
    const result = await ensureGiteaOrg(config(), { fetchImpl })
    expect(result.created).toBe(true)
    expect(result.snapshot).toMatchObject({ state: 'ready', reason: null })
    expect(calls).toHaveLength(3)
    expect(calls[2]?.url).toBe('http://gitea.test:13300/api/v1/orgs')
    expect(calls[2]?.init).toMatchObject({ method: 'POST' })
    expect(JSON.parse(String(calls[2]?.init?.body))).toEqual({
      username: 'beecodeai',
      visibility: 'private',
    })
  })

  it('does not POST when the org already exists', async () => {
    const { fetchImpl, calls } = queueFetch([user(), json({ id: 61 })])
    const result = await ensureGiteaOrg(config(), { fetchImpl })
    expect(result.created).toBe(false)
    expect(calls).toHaveLength(2)
  })

  it('never POSTs with a non-admin token', async () => {
    const { fetchImpl, calls } = queueFetch([user('member', false)])
    await expect(ensureGiteaOrg(config(), { fetchImpl })).rejects.toMatchObject({
      code: 'gitea_service_token_invalid',
    })
    expect(calls).toHaveLength(1)
  })

  it('throws gitea_not_configured without any request when config is missing', async () => {
    const { fetchImpl, calls } = queueFetch([])
    const error = await ensureGiteaOrg(config({ orgName: '', missing: ['归属组织'] }), {
      fetchImpl,
    }).catch((value: unknown) => value)
    expect(error).toBeInstanceOf(GiteaOrgError)
    expect(error).toMatchObject({ code: 'gitea_not_configured' })
    expect(calls).toEqual([])
  })

  it('converges to ready when a concurrent request created the org (422 + recheck 200)', async () => {
    const { fetchImpl } = queueFetch([user(), json({}, 404), json({}, 422), json({ id: 62 })])
    const result = await ensureGiteaOrg(config(), { fetchImpl })
    expect(result.created).toBe(false)
    expect(result.snapshot.state).toBe('ready')
  })

  it('throws gitea_org_name_taken when 422 is confirmed by a 404 recheck', async () => {
    const { fetchImpl } = queueFetch([
      user(),
      json({}, 404),
      json({ message: 'user already exists' }, 422),
      json({}, 404),
    ])
    await expect(ensureGiteaOrg(config(), { fetchImpl })).rejects.toMatchObject({
      code: 'gitea_org_name_taken',
    })
  })

  it('maps POST 403 to gitea_org_no_permission and 401 to gitea_service_token_invalid', async () => {
    const forbidden = queueFetch([user(), json({}, 404), json({}, 403)])
    await expect(
      ensureGiteaOrg(config(), { fetchImpl: forbidden.fetchImpl }),
    ).rejects.toMatchObject({ code: 'gitea_org_no_permission' })

    const unauthorized = queueFetch([user(), json({}, 404), json({}, 401)])
    await expect(
      ensureGiteaOrg(config(), { fetchImpl: unauthorized.fetchImpl }),
    ).rejects.toMatchObject({ code: 'gitea_service_token_invalid' })
  })

  it('throws gitea_org_no_permission when the org is visible but not manageable', async () => {
    const { fetchImpl } = queueFetch([user(), json({}, 403)])
    await expect(ensureGiteaOrg(config(), { fetchImpl })).rejects.toMatchObject({
      code: 'gitea_org_no_permission',
    })
  })
})
