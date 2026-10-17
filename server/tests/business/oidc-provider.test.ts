import { mkdtempSync, rmSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { buildApp } from '../../src/app-builder.js'
import { createServerDependencies, type ServerDependencies } from '../../src/dependencies.js'
import { toNodeHandler } from '../../src/http-bridge.js'
import { preferredUsername } from '../../src/oidc/oidc-claims.js'
import { createHttpDispatcher } from '../../src/oidc/oidc-dispatch.js'
import {
  IDP_SESSION_COOKIE,
  IDP_SESSION_TTL_MS,
  signIdpSession,
} from '../../src/oidc/oidc-session.js'
import { createRouter } from '../../src/router-setup.js'
import { createTestDaemonTransport } from '../fixtures/daemon-transport.js'
import { humanHeaders, seedHumanSession } from '../fixtures/human-session.js'
import { type OpenTestDatabase, openTestDatabase } from '../fixtures/postgres.js'

const GITEA_URL = 'http://gitea.test'
const SOURCE_NAME = 'beecodeai'
const CLIENT_ID = 'gitea-client'
const CLIENT_SECRET = 'gitea-secret'
const REDIRECT_URI = `${GITEA_URL}/user/oauth2/${SOURCE_NAME}/callback`
const GITEA_ENTRY = `${GITEA_URL}/user/oauth2/${SOURCE_NAME}`

const CONFIG_ENV: Record<string, string> = {
  BEECODEAI_SERVER_GITEA_URL: GITEA_URL,
  BEECODEAI_SERVER_GITEA_SSO_SOURCE_NAME: SOURCE_NAME,
  BEECODEAI_SERVER_OIDC_CLIENT_ID: CLIENT_ID,
  BEECODEAI_SERVER_OIDC_CLIENT_SECRET: CLIENT_SECRET,
}

type CookieJar = Map<string, string>

function cookieHeader(jar: CookieJar): string {
  return [...jar].map(([key, value]) => `${key}=${value}`).join('; ')
}

function absorbCookies(response: Response, jar: CookieJar): void {
  for (const cookie of response.headers.getSetCookie()) {
    const index = cookie.indexOf('=')
    if (index <= 0) continue
    jar.set(cookie.slice(0, index).trim(), cookie.slice(index + 1).split(';')[0] ?? '')
  }
}

/** 手工跟随 3xx，带 cookie jar；遇到 Location 里出现 code 就停下返回该 URL。 */
async function follow(
  url: string,
  jar: CookieJar,
  maxHops = 8,
): Promise<{ url: string; status: number; body: string }> {
  let current = url
  for (let hop = 0; hop < maxHops; hop += 1) {
    const response = await fetch(current, {
      redirect: 'manual',
      headers: { cookie: cookieHeader(jar) },
    })
    absorbCookies(response, jar)
    if (response.status >= 300 && response.status < 400) {
      const location = response.headers.get('location')
      if (!location) return { url: current, status: response.status, body: '' }
      current = new URL(location, current).toString()
      if (new URL(current).searchParams.get('code')) {
        return { url: current, status: response.status, body: '' }
      }
      continue
    }
    return { url: current, status: response.status, body: await response.text() }
  }
  return { url: current, status: 0, body: '' }
}

function authorizeUrl(overrides: { clientId?: string; redirectUri?: string } = {}): string {
  const params = new URLSearchParams({
    response_type: 'code',
    client_id: overrides.clientId ?? CLIENT_ID,
    redirect_uri: overrides.redirectUri ?? REDIRECT_URI,
    scope: 'openid profile email',
    state: 'state-123',
  })
  return `${base}/oauth/authorize?${params.toString()}`
}

async function exchangeCode(
  code: string,
  secret = CLIENT_SECRET,
): Promise<{ status: number; body: Record<string, unknown> }> {
  const response = await fetch(`${base}/oauth/token`, {
    method: 'POST',
    headers: {
      'content-type': 'application/x-www-form-urlencoded',
      authorization: `Basic ${Buffer.from(`${CLIENT_ID}:${secret}`).toString('base64')}`,
    },
    body: new URLSearchParams({
      grant_type: 'authorization_code',
      code,
      redirect_uri: REDIRECT_URI,
    }).toString(),
  })
  return { status: response.status, body: (await response.json()) as Record<string, unknown> }
}

function decodeIdToken(idToken: string): Record<string, unknown> {
  const segment = idToken.split('.')[1] ?? ''
  return JSON.parse(Buffer.from(segment, 'base64url').toString('utf8')) as Record<string, unknown>
}

let server: Server | undefined
let server2: Server | undefined
let base = ''
let target: OpenTestDatabase
let deps: ServerDependencies
let humanToken = ''
let root = ''

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), 'oidc-provider-'))
  target = await openTestDatabase('oidc_provider')
  humanToken = await seedHumanSession(target.database, 'oidc', { isSuperAdmin: true })
  for (const [key, value] of Object.entries(CONFIG_ENV)) process.env[key] = value
  server = createServer()
  await new Promise<void>((resolve) => server?.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('missing address')
  base = `http://127.0.0.1:${address.port}`
  deps = createServerDependencies(target.database, {
    daemonTransport: createTestDaemonTransport(target.database),
    publicUrl: base,
    attachmentDir: join(root, 'attachments'),
  })
  const app = buildApp({ deps, router: createRouter() })
  server.on('request', createHttpDispatcher(deps, toNodeHandler(app)))
})

afterEach(async () => {
  if (server2) await new Promise<void>((resolve) => server2?.close(() => resolve()))
  server2 = undefined
  if (server) await new Promise<void>((resolve) => server?.close(() => resolve()))
  server = undefined
  await target?.cleanup()
  if (root) rmSync(root, { recursive: true, force: true })
  for (const key of Object.keys(CONFIG_ENV)) delete process.env[key]
})

describe('OIDC discovery', () => {
  it('publishes exactly the contracted endpoints, scopes, claims and algorithms', async () => {
    const response = await fetch(`${base}/.well-known/openid-configuration`)
    expect(response.status).toBe(200)
    const discovery = (await response.json()) as Record<string, unknown>
    expect(discovery.issuer).toBe(base)
    expect(discovery.authorization_endpoint).toBe(`${base}/oauth/authorize`)
    expect(discovery.token_endpoint).toBe(`${base}/oauth/token`)
    expect(discovery.userinfo_endpoint).toBe(`${base}/oauth/userinfo`)
    expect(discovery.jwks_uri).toBe(`${base}/oauth/jwks`)
    expect(discovery.response_types_supported).toEqual(['code'])
    expect(discovery.grant_types_supported).toEqual(['authorization_code'])
    expect(discovery.subject_types_supported).toEqual(['public'])
    expect(discovery.id_token_signing_alg_values_supported).toEqual(['RS256'])
    expect(new Set(discovery.scopes_supported as string[])).toEqual(
      new Set(['openid', 'profile', 'email']),
    )
    // 本合同的业务 claims 必须全部声明；provider 额外声明标准 OIDC claims（auth_time/iss/sid），
    // 不额外增加任何非标 claim。
    const claimsSupported = discovery.claims_supported as string[]
    for (const required of ['sub', 'preferred_username', 'name', 'email', 'email_verified']) {
      expect(claimsSupported).toContain(required)
    }
    const allowed = new Set([
      'sub',
      'preferred_username',
      'name',
      'email',
      'email_verified',
      'auth_time',
      'iss',
      'sid',
    ])
    expect(claimsSupported.filter((claim) => !allowed.has(claim))).toEqual([])
    expect(new Set(discovery.token_endpoint_auth_methods_supported as string[])).toEqual(
      new Set(['client_secret_basic', 'client_secret_post']),
    )
  })
})

describe('authorize without a valid IdP session', () => {
  it('returns a prompt page and never issues a code (no cookie)', async () => {
    const result = await follow(authorizeUrl(), new Map())
    expect(result.status).toBe(200)
    expect(result.body).toContain('艺爪编程')
    expect(result.body).not.toContain('code=')
  })

  it('rejects a forged session cookie', async () => {
    const jar: CookieJar = new Map([[IDP_SESSION_COOKIE, 'v1.1.9999999999999.forged']])
    const result = await follow(authorizeUrl(), jar)
    expect(result.status).toBe(200)
    expect(result.body).not.toContain('code=')
  })

  it('rejects an expired session cookie', async () => {
    const jar: CookieJar = new Map([
      [IDP_SESSION_COOKIE, signIdpSession(1, Date.now() - IDP_SESSION_TTL_MS - 1_000)],
    ])
    const result = await follow(authorizeUrl(), jar)
    expect(result.status).toBe(200)
    expect(result.body).not.toContain('code=')
  })
})

describe('full authorization code flow', () => {
  it('issues code, exchanges with client_secret_basic, and userinfo sub matches id_token', async () => {
    const user = await target.one<{ id: number; email: string }>(
      'SELECT "id", "email" FROM "users" LIMIT 1',
    )
    if (!user) throw new Error('seeded user missing')

    const jar: CookieJar = new Map()
    const ticketResponse = await fetch(`${base}/api/oidc/ssoTicket`, {
      method: 'POST',
      headers: { ...humanHeaders(humanToken), 'content-type': 'application/json' },
      body: JSON.stringify({}),
    })
    expect(ticketResponse.status).toBe(200)
    const ticketBody = (await ticketResponse.json()) as { url: string }
    expect(ticketBody.url).toContain(`${base}/oauth/sso?ticket=`)

    const handoff = await fetch(ticketBody.url, { redirect: 'manual' })
    absorbCookies(handoff, jar)
    expect(handoff.status).toBe(302)
    expect(handoff.headers.get('location')).toBe(GITEA_ENTRY)
    expect(jar.has(IDP_SESSION_COOKIE)).toBe(true)

    const authorized = await follow(authorizeUrl(), jar)
    const code = new URL(authorized.url).searchParams.get('code')
    expect(code).toBeTruthy()
    expect(new URL(authorized.url).searchParams.get('state')).toBe('state-123')

    // 错误的 client_secret 必须先被拒绝，且不消耗 code。
    const wrongSecret = await exchangeCode(code ?? '', 'wrong-secret')
    expect(wrongSecret.status).toBe(401)

    const token = await exchangeCode(code ?? '')
    expect(token.status).toBe(200)
    const idToken = token.body.id_token as string
    const accessToken = token.body.access_token as string
    expect(idToken).toBeTruthy()
    expect(accessToken).toBeTruthy()

    const payload = decodeIdToken(idToken)
    expect(payload.iss).toBe(base)
    expect(payload.aud).toBe(CLIENT_ID)
    expect(payload.sub).toBe(String(user.id))
    expect(payload.preferred_username).toBe(preferredUsername(user.email, user.id))
    expect(payload.email).toBe(user.email)
    expect(payload.email_verified).toBe(true)

    const userinfo = await fetch(`${base}/oauth/userinfo`, {
      headers: { authorization: `Bearer ${accessToken}` },
    })
    expect(userinfo.status).toBe(200)
    const claims = (await userinfo.json()) as Record<string, unknown>
    expect(claims.sub).toBe(String(user.id))
    expect(claims.sub).toBe(payload.sub)

    const reuse = await exchangeCode(code ?? '')
    expect(reuse.status).toBe(400)
    expect(reuse.body.error).toBe('invalid_grant')
  })

  it('rejects a redirect_uri that is not in the exact whitelist', async () => {
    const result = await follow(
      authorizeUrl({ redirectUri: 'http://evil.test/user/oauth2/beecodeai/callback' }),
      new Map(),
    )
    expect(result.status).toBe(400)
    expect(result.url).not.toContain('code=')
  })

  it('keeps jwks (kid / modulus) stable across two provider instances on the same database', async () => {
    const first = (await (await fetch(`${base}/oauth/jwks`)).json()) as {
      keys: Array<Record<string, unknown>>
    }
    const firstKey = first.keys[0]
    expect(firstKey?.kid).toBeTruthy()

    const persisted = await target.one<{ key: string }>(
      'SELECT "key" FROM "serverConfigs" WHERE "key" = $1',
      ['BEECODEAI_SERVER_OIDC_SIGNING_KEY_PEM'],
    )
    expect(persisted?.key).toBe('BEECODEAI_SERVER_OIDC_SIGNING_KEY_PEM')

    const deps2 = createServerDependencies(target.database, {
      daemonTransport: createTestDaemonTransport(target.database),
      publicUrl: base,
      attachmentDir: join(root, 'attachments-2'),
    })
    const app2 = buildApp({ deps: deps2, router: createRouter() })
    server2 = createServer(createHttpDispatcher(deps2, toNodeHandler(app2)))
    await new Promise<void>((resolve) => server2?.listen(0, '127.0.0.1', resolve))
    const address2 = server2.address()
    if (!address2 || typeof address2 === 'string') throw new Error('missing address2')
    const base2 = `http://127.0.0.1:${address2.port}`
    const second = (await (await fetch(`${base2}/oauth/jwks`)).json()) as {
      keys: Array<Record<string, unknown>>
    }
    expect(second.keys[0]?.kid).toBe(firstKey?.kid)
    expect(second.keys[0]?.n).toBe(firstKey?.n)
  })

  it('applies a saved client_id without restarting the server', async () => {
    const before = await follow(authorizeUrl(), new Map())
    expect(before.status).toBe(200)
    expect(before.body).toContain('艺爪编程')

    const update = await fetch(`${base}/api/serverConfig/update`, {
      method: 'POST',
      headers: { ...humanHeaders(humanToken), 'content-type': 'application/json' },
      body: JSON.stringify({
        entries: [{ key: 'BEECODEAI_SERVER_OIDC_CLIENT_ID', value: 'rotated-client' }],
      }),
    })
    expect(update.status).toBe(200)

    const oldClient = await follow(authorizeUrl(), new Map())
    expect(oldClient.status).toBe(400)

    const newClient = await follow(authorizeUrl({ clientId: 'rotated-client' }), new Map())
    expect(newClient.status).toBe(200)
    expect(newClient.body).toContain('艺爪编程')
  })
})
