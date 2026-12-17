import { readdirSync, readFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { buildApp, contentDisposition } from '../../src/app-builder.js'
import { openDatabase } from '../../src/db/database.js'
import { createServerDependencies } from '../../src/dependencies.js'
import type { HealthSource } from '../../src/health-response.js'
import { toNodeHandler } from '../../src/http-bridge.js'
import { logHttpIn, logHttpOut } from '../../src/request-logger.js'
import { createRouter } from '../../src/router-setup.js'
import { createTestDaemonTransport } from '../fixtures/daemon-transport.js'
import { createTestDatabase } from '../fixtures/postgres.js'

const cleanup: Array<() => Promise<void>> = []
afterEach(async () => {
  for (const fn of cleanup.splice(0).reverse()) await fn()
})

it('encodes download filenames without allowing header or path injection', () => {
  expect(contentDisposition('../提案\r\nX-Evil: yes.md')).toBe(
    "inline; filename*=UTF-8''..%E6%8F%90%E6%A1%88X-Evil%3A%20yes.md",
  )
  expect(contentDisposition('报告.md', true)).toBe(
    "attachment; filename*=UTF-8''%E6%8A%A5%E5%91%8A.md",
  )
})

it('does not write Workfile paths from request bodies to structured logs', () => {
  const log = vi.spyOn(console, 'log').mockImplementation(() => undefined)
  logHttpIn('rid', 'POST', '/api/workfile/create', 123)

  const emitted = log.mock.calls.flat().join('\n')
  expect(emitted).not.toContain('/private/work')
  expect(emitted).not.toContain('body')
  log.mockRestore()
})

it('does not write search request or successful response bodies to structured logs', () => {
  const log = vi.spyOn(console, 'log').mockImplementation(() => undefined)
  logHttpIn('rid', 'POST', '/api/task/search', 23)
  logHttpOut('rid', 'POST', '/api/task/search', 200, 5, 4_096)

  const emitted = log.mock.calls.flat().join('\n')
  expect(emitted).not.toContain('private query')
  expect(emitted).not.toContain('private result')
  expect(emitted).not.toContain('"body"')
  log.mockRestore()
})

it('does not write successful response bodies to structured logs', () => {
  const log = vi.spyOn(console, 'log').mockImplementation(() => undefined)
  logHttpOut('rid', 'POST', '/api/task/list', 200, 5, 3_800_000)

  const emitted = log.mock.calls.flat().join('\n')
  expect(emitted).not.toContain('successful-response-canary')
  expect(emitted).not.toContain('"body"')
  log.mockRestore()
})

it('logs an offline-daemon 503 as warn and keeps other 5xx at error', () => {
  const log = vi.spyOn(console, 'log').mockImplementation(() => undefined)
  logHttpOut(
    'rid',
    'POST',
    '/api/computer/resource',
    503,
    1,
    102,
    JSON.stringify({ code: 'ComputerOffline', message: 'Daemon is unreachable' }),
  )
  logHttpOut(
    'rid',
    'POST',
    '/api/pullRequest/view',
    500,
    90,
    226,
    JSON.stringify({ code: 'PullRequestViewFailed', message: 'not found' }),
  )

  const levels = log.mock.calls.map(([line]) => JSON.parse(String(line)).level)
  expect(levels).toEqual(['warn', 'error'])
  log.mockRestore()
})

it('does not write request bodies to structured logs', () => {
  const log = vi.spyOn(console, 'log').mockImplementation(() => undefined)
  logHttpIn('rid', 'POST', '/api/comment/create', 123)

  const emitted = log.mock.calls.flat().join('\n')
  expect(emitted).not.toContain('request-body-canary')
  expect(emitted).not.toContain('"body"')
  log.mockRestore()
})
async function startHttp(
  buildId: string | undefined = '20260816051456-6a335a4155d9',
  serverId: string | null = null,
  health?: HealthSource,
): Promise<string> {
  const target = await createTestDatabase('server_kernel_http')
  const db = await openDatabase(target.appUrl)
  const deps = createServerDependencies(db, {
    daemonTransport: createTestDaemonTransport(db),
    publicUrl: 'http://127.0.0.1',
  })
  const app = buildApp({
    deps,
    router: createRouter(),
    buildId,
    serverId,
    ...(health ? { health } : {}),
  })
  const server = createServer(toNodeHandler(app, deps))
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  cleanup.push(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()))
    await db.close()
    await target.drop()
  })
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('missing address')
  return `http://127.0.0.1:${address.port}`
}

describe('minimal HTTP kernel', () => {
  let previousGiteaUrl: string | undefined
  beforeEach(() => {
    previousGiteaUrl = process.env.BEECODEAI_SERVER_GITEA_URL
    delete process.env.BEECODEAI_SERVER_GITEA_URL
  })
  afterEach(() => {
    if (previousGiteaUrl === undefined) delete process.env.BEECODEAI_SERVER_GITEA_URL
    else process.env.BEECODEAI_SERVER_GITEA_URL = previousGiteaUrl
  })

  it('answers liveness and health by GET and POST, and rejects other methods', async () => {
    const base = await startHttp()
    const send = (path: string, method: string, headers: Record<string, string> = {}) =>
      fetch(`${base}${path}`, {
        method,
        headers,
        ...(method === 'POST' ? { body: '{}' } : {}),
      })
    const healthBody = {
      service: 'beecodeai-server',
      buildId: '20260816051456-6a335a4155d9',
      deployment: null,
      serverId: null,
      state: 'ready',
      error: null,
      database: { connected: true, latencyMs: null },
      ready: true,
      initialized: false,
      search: { state: 'unavailable', pendingDocuments: 0, oldestPendingAt: null },
      giteaEnabled: false,
    }
    for (const method of ['GET', 'POST']) {
      const health = await send('/api/server/health', method, { 'x-request-id': 'rid' })
      expect(health.status, method).toBe(200)
      expect(health.headers.get('x-request-id')).toBe('rid')
      expect(health.headers.get('cache-control')).toBe('no-store')
      expect(await health.json()).toEqual(healthBody)

      const liveness = await send('/api/server/liveness', method)
      expect(liveness.status, method).toBe(200)
      expect(liveness.headers.get('cache-control')).toBe('no-store')
      expect(await liveness.json()).toEqual({
        service: 'beecodeai-server',
        buildId: '20260816051456-6a335a4155d9',
        deployment: null,
        serverId: null,
      })
    }
    for (const path of ['/api/server/health', '/api/server/liveness']) {
      for (const method of ['PUT', 'DELETE']) {
        const response = await send(path, method)
        expect(response.status, `${method} ${path}`).toBe(405)
        expect(await response.json()).toEqual({
          code: 'MethodNotAllowed',
          message: 'Method not allowed',
        })
      }
    }
    for (const method of ['daemon/ping', 'daemon/info', 'runtimeWorker/attach']) {
      const response = await fetch(`${base}/api/${method}`, { method: 'POST', body: '{}' })
      expect(response.status).toBe(404)
      expect(await response.json()).toEqual({
        code: 'MethodNotFound',
        message: `接口方法不存在：${method}`,
      })
    }
    expect((await fetch(`${base}/api/status`)).status).toBe(404)
  })

  it('answers liveness without touching the database', async () => {
    let probes = 0
    const base = await startHttp(undefined, null, {
      ensureReady() {},
      probe: async () => {
        probes += 1
        return { connected: false, latencyMs: null, error: 'connection_refused' }
      },
      snapshot: () => ({
        databaseReady: false,
        bootstrapReady: false,
        databaseError: null,
        bootstrapError: null,
      }),
    })

    const liveness = await fetch(`${base}/api/server/liveness`)
    expect(liveness.status).toBe(200)
    expect(probes).toBe(0)

    const health = await fetch(`${base}/api/server/health`)
    expect(health.status).toBe(200)
    expect(await health.json()).toMatchObject({
      state: 'database_unavailable',
      ready: false,
      initialized: null,
    })
    expect(probes).toBe(1)
  })

  it('omits buildId for a development build', async () => {
    const response = await fetch(`${await startHttp('')}/api/server/health`, {
      method: 'POST',
      body: '{}',
    })
    expect(await response.json()).toEqual({
      service: 'beecodeai-server',
      deployment: null,
      serverId: null,
      state: 'ready',
      error: null,
      database: { connected: true, latencyMs: null },
      ready: true,
      initialized: false,
      search: { state: 'unavailable', pendingDocuments: 0, oldestPendingAt: null },
      giteaEnabled: false,
    })
  })

  it('exposes the deployment serverId from the injected env value', async () => {
    const base = await startHttp(undefined, '0123456789abcdef0123456789abcdef')
    const health = (await (
      await fetch(`${base}/api/server/health`, { method: 'POST', body: '{}' })
    ).json()) as { serverId?: string | null }
    expect(health.serverId).toBe('0123456789abcdef0123456789abcdef')
  })

  it('reports giteaEnabled only when Gitea is fully configured', async () => {
    const base = await startHttp()
    const readHealth = async () =>
      (await (await fetch(`${base}/api/server/health`, { method: 'POST', body: '{}' })).json()) as {
        giteaEnabled?: boolean
      }

    try {
      expect((await readHealth()).giteaEnabled).toBe(false)
      // 只填地址、没填令牌：同步用不了，入口也不该出现（与 isGiteaConfigured 同一判据）。
      process.env.BEECODEAI_SERVER_GITEA_URL = 'http://gitea.test:3000'
      expect((await readHealth()).giteaEnabled).toBe(false)
      process.env.BEECODEAI_SERVER_GITEA_SERVICE_TOKEN = 'service-token'
      expect((await readHealth()).giteaEnabled).toBe(true)
    } finally {
      delete process.env.BEECODEAI_SERVER_GITEA_URL
      delete process.env.BEECODEAI_SERVER_GITEA_SERVICE_TOKEN
    }
    expect((await readHealth()).giteaEnabled).toBe(false)
  })

  it('放行跨源 POST 与预检按 Origin 白名单：默认不放行，配置后才回显该 Origin', async () => {
    const origin = 'http://127.0.0.1:9380'
    const healthUrl = (base: string): string => `${base}/api/server/health`
    const preflightOf = (base: string) =>
      fetch(healthUrl(base), {
        method: 'OPTIONS',
        headers: {
          origin,
          'access-control-request-method': 'POST',
          'access-control-request-headers': 'content-type,x-request-id',
        },
      })

    // 本地开发改走 vite 代理（同源），所以这个来源默认不再被通配放行。
    const blockedPreflight = await preflightOf(await startHttp())
    expect(blockedPreflight.status).toBe(204)
    expect(blockedPreflight.headers.get('access-control-allow-origin')).toBeNull()
    const blockedPost = await fetch(healthUrl(await startHttp()), {
      method: 'POST',
      headers: { origin, 'content-type': 'application/json', 'x-request-id': 'webapp-rid' },
      body: '{}',
    })
    expect(blockedPost.headers.get('access-control-allow-origin')).toBeNull()

    process.env.BEECODEAI_SERVER_CORS_ORIGINS = origin
    try {
      const allowedBase = await startHttp()
      const preflight = await preflightOf(allowedBase)
      expect(preflight.status).toBe(204)
      expect(preflight.headers.get('access-control-allow-origin')).toBe(origin)
      expect(preflight.headers.get('vary')).toContain('Origin')
      expect(preflight.headers.get('access-control-allow-methods')).toBe('GET,POST,OPTIONS')
      expect(preflight.headers.get('access-control-allow-headers')).toBe(
        'Authorization,Content-Type,X-Request-Id,X-BeeCodeAI-Caller-Session-Id',
      )

      for (const body of ['{}', '{']) {
        const response = await fetch(healthUrl(allowedBase), {
          method: 'POST',
          headers: { origin, 'content-type': 'application/json', 'x-request-id': 'webapp-rid' },
          body,
        })
        expect(response.headers.get('access-control-allow-origin')).toBe(origin)
      }
    } finally {
      delete process.env.BEECODEAI_SERVER_CORS_ORIGINS
    }
  })

  it('returns a flat parse error with no advisory fields', async () => {
    // 探针不解析 body（GET/POST 都直接回答），解析失败的错误信封用普通 RPC 验证。
    const response = await fetch(`${await startHttp()}/api/auth/bootstrap`, {
      method: 'POST',
      body: '{',
    })
    expect(response.status).toBe(400)
    const body = (await response.json()) as Record<string, unknown>
    expect(body).toEqual({ code: 'ParseError', message: 'JSON parse failed' })
    for (const field of ['error', 'server_time', 'retryable', 'receipt'])
      expect(body).not.toHaveProperty(field)
  })
})

describe('static boundary', () => {
  it('contains no daemon execution trees or SDK dependency', () => {
    const pkg = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8'))
    expect(pkg.name).toBe('beecodeai-server')
    expect(Object.keys(pkg.dependencies)).not.toContain('@anthropic-ai/claude-agent-sdk')
    const entries = readdirSync(new URL('../../src/', import.meta.url))
    for (const name of ['runtime', 'session', 'resources', 'client', 'cli', 'session-context.ts'])
      expect(entries).not.toContain(name)
    expect(readdirSync(new URL('../../', import.meta.url))).not.toContain('bin')
  })
})

it('keeps runtime types sourced from the canonical types module without a Drizzle enum', async () => {
  const runtimeTypes = await import('../../src/schemas/runtime-types.js')
  const schemaSource = readFileSync(new URL('../../src/db/schema.ts', import.meta.url), 'utf8')
  expect(schemaSource).not.toMatch(/'claude'.*'codex'.*'opencode'/s)
  expect(runtimeTypes.AGENT_RUNTIME_TYPES).toEqual([
    'deepseekharness',
    'pi',
    'claude',
    'codex',
    'codebuddy',
    'opencode',
    'goose',
    'kimicode',
    'mimocode',
    'qwencode',
    'antigravity',
  ])
})

it('registers exactly the canonical Methods list and rejects duplicate registration', async () => {
  const { SERVER_METHODS } = await import('../../src/methods.js')
  const router = createRouter()
  expect(router.methods()).toEqual([...SERVER_METHODS].sort())
  expect(() => router.register(SERVER_METHODS[0]!, async () => ({}))).toThrow(
    `DuplicateMethod:${SERVER_METHODS[0]}`,
  )
  for (const method of router.methods()) {
    expect(method).toMatch(/^[a-z][A-Za-z]*(?:\/[a-z][A-Za-z]*)+$/)
    expect(method).not.toContain('/internal/')
  }
})
