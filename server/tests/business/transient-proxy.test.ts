import { mkdtempSync, rmSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { buildApp } from '../../src/app-builder.js'
import { openDatabase, type ServerDatabase } from '../../src/db/database.js'
import { createServerDependencies } from '../../src/dependencies.js'
import { toNodeHandler } from '../../src/http-bridge.js'
import { createRouter } from '../../src/router-setup.js'

let root: string
let db: ServerDatabase
let api: Server
let daemon: Server
let base: string
let daemonBase: string
const calls: Array<{ path: string; body: unknown; requestId?: string }> = []
let daemonHandler: (path: string, body: unknown) => { status?: number; body: unknown }

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), 'transient-proxy-'))
  calls.length = 0
  daemonHandler = (path) => {
    if (path === '/api/daemon/computer/health') return { body: { ok: true, computerId: 'c1' } }
    if (path === '/api/daemon/runtime/models')
      return {
        body: {
          supported: true,
          loggedIn: true,
          account: { email: 'a@example.test' },
          items: [{ value: '', displayName: 'Default', description: 'Default model' }],
          emptyMessage: '',
        },
      }
    if (path === '/api/daemon/session/interrupt') return { body: { interrupted: true } }
    if (path === '/api/daemon/session/gitStatus') return { body: { status: 'not_git' } }
    if (path === '/api/daemon/session/contextUsage')
      return {
        body: {
          status: 'unavailable',
          reason: 'sdk_not_supported',
          message: 'unsupported',
          runtime: 'claude',
        },
      }
    if (path === '/api/daemon/runtime/provider-self-test') return { body: { results: [] } }
    if (path === '/api/daemon/runtime/agent-self-test') return { body: { ok: true, durationMs: 1 } }
    if (path === '/api/daemon/runtime/usage')
      return {
        body: {
          generatedAt: 1,
          durationMs: 1,
          since: '2026-01-01',
          until: '2026-01-02',
          timezone: 'UTC',
          ccusageVersion: '1',
          sources: [],
          taskUsage: [],
          attribution: {
            matchedSessions: 0,
            totalSessions: 0,
            matchedTokens: 0,
            totalSessionTokens: 0,
            sessionTokenCoverage: null,
          },
        },
      }
    return { status: 404, body: { code: 'MethodNotFound', message: 'missing' } }
  }
  daemon = createServer(async (req, res) => {
    const chunks: Buffer[] = []
    for await (const chunk of req) chunks.push(Buffer.from(chunk))
    const body = JSON.parse(Buffer.concat(chunks).toString() || '{}')
    calls.push({ path: req.url ?? '', body, requestId: req.headers['x-request-id'] as string })
    const result = daemonHandler(req.url ?? '', body)
    res.writeHead(result.status ?? 200, { 'content-type': 'application/json' })
    res.end(JSON.stringify(result.body))
  })
  await new Promise<void>((resolve) => daemon.listen(0, '127.0.0.1', resolve))
  const da = daemon.address()
  if (!da || typeof da === 'string') throw new Error('daemon address')
  daemonBase = `http://127.0.0.1:${da.port}`

  db = openDatabase(join(root, 'server.db'))
  db.sqlite.exec(`
    INSERT INTO computers(id,displayName,daemonEndpoint,createdAt,updatedAt) VALUES('c1','C1','${daemonBase}',1,1),('c2','C2',NULL,1,1);
    INSERT INTO modelProviders(id,createdAt,updatedAt) VALUES('p1',1,1);
    INSERT INTO agents(id,computerId,providerId,runtimeType,createdAt,updatedAt) VALUES('a1','c1','p1','claude',1,1);
    INSERT INTO repos(id,repoType,gitUrl,createdAt,updatedAt) VALUES('r1','git','https://github.com/acme/repo.git',1,1);
    INSERT INTO tasks(id,num,repoId,title,status,agentIds,executorAgentId,createdAt,updatedAt) VALUES('t1',1,'r1','T','open','["a1"]','a1',1,1);
    INSERT INTO sessions(id,taskId,agentId,computerId,desiredState,createdAt,updatedAt) VALUES('s1','t1','a1','c1','active',1,1);
  `)
  const app = buildApp({
    deps: createServerDependencies(db, { publicUrl: 'https://center.test', daemonTimeoutMs: 500 }),
    router: createRouter(),
    version: 'test',
  })
  api = createServer(toNodeHandler(app))
  await new Promise<void>((resolve) => api.listen(0, '127.0.0.1', resolve))
  const address = api.address()
  if (!address || typeof address === 'string') throw new Error('api address')
  base = `http://127.0.0.1:${address.port}`
})
afterEach(async () => {
  await new Promise<void>((resolve) => api.close(() => resolve()))
  await new Promise<void>((resolve) => daemon.close(() => resolve()))
  db.close()
  rmSync(root, { recursive: true, force: true })
})
async function rpc(method: string, params: unknown, requestId = 'request-1') {
  const response = await fetch(`${base}/api/${method}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-request-id': requestId },
    body: JSON.stringify(params),
  })
  return { response, body: (await response.json()) as Record<string, unknown> }
}

it('validates canonical relations then routes transient calls with exact bodies and no persistence', async () => {
  const before = db.sqlite.serialize()
  const cases = [
    ['computer/status', { computerId: 'c1' }, '/api/daemon/computer/health', { computerId: 'c1' }],
    [
      'runtime/listModels',
      { computerId: 'c1', runtimeType: 'claude' },
      '/api/daemon/runtime/models',
      { runtimeType: 'claude' },
    ],
    [
      'session/interrupt',
      { sessionId: 's1' },
      '/api/daemon/session/interrupt',
      { sessionId: 's1' },
    ],
    [
      'session/gitStatus',
      { sessionId: 's1' },
      '/api/daemon/session/gitStatus',
      { sessionId: 's1' },
    ],
    [
      'session/contextUsage',
      { sessionId: 's1' },
      '/api/daemon/session/contextUsage',
      { sessionId: 's1' },
    ],
    [
      'modelProvider/selfTest',
      { providerId: 'p1', computerId: 'c1' },
      '/api/daemon/runtime/provider-self-test',
      { providerId: 'p1' },
    ],
    ['agent/selfTest', { agentId: 'a1' }, '/api/daemon/runtime/agent-self-test', { agentId: 'a1' }],
    ['usage/generate', { computerId: 'c1', days: 7 }, '/api/daemon/runtime/usage', { days: 7 }],
  ] as const
  for (const [method, params, path, body] of cases) {
    const result = await rpc(method, params)
    expect(result.response.status, method).toBe(200)
    expect(calls.at(-1), method).toMatchObject({ path, body, requestId: 'request-1' })
  }
  expect(db.sqlite.serialize()).toStrictEqual(before)
})

it('rejects unknown input, missing relations, deleted/offline computers before any daemon call', async () => {
  expect((await rpc('session/gitStatus', { sessionId: 'missing' })).body.code).toBe(
    'SessionNotFound',
  )
  expect(
    (await rpc('runtime/listModels', { computerId: 'c2', runtimeType: 'claude' })).body.code,
  ).toBe('ComputerOffline')
  expect(
    (await rpc('modelProvider/selfTest', { providerId: 'missing', computerId: 'c1' })).body.code,
  ).toBe('ObjectNotFound')
  expect((await rpc('agent/selfTest', { agentId: 'missing' })).body.code).toBe('ObjectNotFound')
  expect((await rpc('session/interrupt', { sessionId: 's1', computerId: 'c2' })).body.code).toBe(
    'InvalidParams',
  )
  expect(calls).toHaveLength(0)
})

it('maps malformed daemon success to 502 and timeout to OutcomeUnknown without retry', async () => {
  daemonHandler = () => ({ body: { supported: true, unexpected: true } })
  const malformed = await rpc('runtime/listModels', { computerId: 'c1', runtimeType: 'claude' })
  expect(malformed.response.status).toBe(502)
  expect(malformed.body.code).toBe('InvalidDaemonResponse')
  expect(calls).toHaveLength(1)

  daemonHandler = () => {
    const until = Date.now() + 600
    while (Date.now() < until) {}
    return {
      body: { supported: false, loggedIn: false, account: null, items: [], emptyMessage: '' },
    }
  }
  const timeout = await rpc('runtime/listModels', { computerId: 'c1', runtimeType: 'claude' })
  expect(timeout.response.status).toBe(504)
  expect(timeout.body.code).toBe('OutcomeUnknown')
  expect(calls).toHaveLength(2)
})

it('proxies camelCase resource and runtimeInfo responses without schema rejection', async () => {
  daemonHandler = (path) => {
    if (path === '/api/daemon/runtime/runtimeInfo')
      return {
        body: {
          items: [
            {
              type: 'claude',
              name: 'Claude Code',
              supportsBuiltinModels: true,
              registered: true,
            },
          ],
        },
      }
    if (path === '/api/daemon/runtime/resource')
      return {
        body: {
          isolation: 'noop',
          fallbackReason: 'not-delegated',
          guard: {
            psi: { memory: 'warning', io: 'ok' },
            limits: { cpuCores: 1, memoryHighBytes: 2, memoryMaxBytes: 3 },
          },
          disk: { status: 'unavailable', path: '', error: 'unavailable' },
          btrfs: {
            health: { status: 'unavailable', path: '', error: 'unavailable' },
            subvolumes: { status: 'unavailable', error: 'unavailable' },
          },
          thermal: { sensors: [] },
          activeSessionCount: 0,
          sessions: [],
          heavyWorkloads: [],
        },
      }
    return { status: 404, body: { code: 'MethodNotFound', message: 'missing' } }
  }

  const runtimeInfo = await rpc('computer/runtimeInfo', { computerId: 'c1' })
  expect(runtimeInfo.response.status).toBe(200)
  expect(runtimeInfo.body.items).toMatchObject([{ type: 'claude' }])

  const resource = await rpc('computer/resource', { computerId: 'c1' })
  expect(resource.response.status).toBe(200)
  expect(resource.body).toMatchObject({
    fallbackReason: 'not-delegated',
    guard: { limits: { memoryMaxBytes: 3 } },
  })
  expect(calls.find((call) => call.path.endsWith('/runtime/runtimeInfo'))?.body).toEqual({})
  expect(calls.find((call) => call.path.endsWith('/runtime/resource'))?.body).toEqual({})
})
