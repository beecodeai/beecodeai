import { mkdtempSync, rmSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { eq } from 'drizzle-orm'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { buildApp } from '../../src/app-builder.js'
import { applyCheckupManifest } from '../../src/cloud-manifest.js'
import { computerTokenHash } from '../../src/computer-token.js'
import type { ServerDatabase } from '../../src/db/database.js'
import { computers } from '../../src/db/schema.js'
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
import { encryptSeededSecrets } from '../fixtures/secrets.js'

let root: string
let db: ServerDatabase
let target: OpenTestDatabase
let api: Server
let daemon: Server
let base: string
let daemonBase: string
let humanToken: string
const calls: Array<{ path: string; body: unknown; requestId?: string }> = []
const INSTANCE_ID = '11111111-1111-4111-8111-111111111111'
const COMPUTER_TOKEN = '1.AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA'
let daemonHandler: (
  path: string,
  body: unknown,
) =>
  | { status?: number; body: unknown; headers?: Record<string, string>; raw?: boolean }
  | Promise<{ status?: number; body: unknown; headers?: Record<string, string>; raw?: boolean }>

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), 'transient-proxy-'))
  process.env.BEECODEAI_SERVER_ARTIFACTS_DIR = join(root, 'artifacts')
  calls.length = 0
  daemonHandler = (path) => {
    if (path === '/api/daemon/computer/verify') return { body: { success: true } }
    if (path === '/api/daemon/status')
      return {
        body: {
          status: 'ok',
          computerId: 1,
          instanceId: INSTANCE_ID,
          buildId: '20260816051456-6a335a4155d9',
        },
      }
    if (path === '/api/daemon/agent/modelOptions')
      return {
        body: {
          modelApis: ['anthropic.messages'],
          reasoningEfforts: [null, 'high'],
          toolsModes: ['ptc', 'native'],
          builtinModels: {
            supported: true,
            loggedIn: true,
            account: { account: 'a@example.test' },
            items: [
              {
                value: '',
                displayName: 'Default',
                description: 'Default model',
              },
            ],
            emptyMessage: '',
          },
        },
      }
    if (path === '/api/daemon/codebuddy/authStart')
      return {
        body: {
          attemptId: '22222222-2222-4222-8222-222222222222',
          authUrl: 'https://auth.example.test/login',
          expiresAt: Date.now() + 300_000,
          linkExpiresAt: Date.now() + 60_000,
        },
      }
    if (path === '/api/daemon/codebuddy/authStatus') return { body: { status: 'pending' } }
    if (path === '/api/daemon/codebuddy/authCancel') return { body: { cancelled: true } }
    if (path === '/api/daemon/antigravity/authStart')
      return {
        body: {
          attemptId: '22222222-2222-4222-8222-222222222222',
          url: 'https://accounts.google.com/o/oauth2/auth?client_id=x',
          expiresAt: Date.now() + 300_000,
        },
      }
    if (path === '/api/daemon/antigravity/authSubmitCode') return { body: { status: 'succeeded' } }
    if (path === '/api/daemon/antigravity/authCancel') return { body: { cancelled: true } }
    if (path === '/api/daemon/antigravity/authLogout') return { body: { loggedOut: true } }
    if (path === '/api/daemon/runtime/install') return { body: { installing: true } }
    if (path === '/api/daemon/usage/ccusageInstall') return { body: { installing: true } }
    if (path === '/api/daemon/usage/ccusageStatus')
      return {
        body: {
          installable: true,
          available: true,
          version: '20.0.20',
          installing: false,
        },
      }
    if (path === '/api/daemon/session/status')
      return {
        body: {
          sessions: [
            {
              sessionId: 1,
              runtimePresent: true,
              lastStatus: 'idle',
              workdir: '/srv/exact runtime cwd',
              checkpoint: {
                runtimeType: 'claude',
                runtimeSessionId: 'runtime-1',
                lastConsumedEventId: 12,
                taskId: 1,
                agentId: 1,
              },
            },
          ],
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
    if (path === '/api/daemon/session/runtimeInfo')
      return {
        body: {
          runtime: 'claude',
          context: {
            status: 'available',
            value: {
              contextWindow: 200000,
              tokensUsed: 50000,
              tokensLeft: 150000,
              usagePercent: 25,
            },
            source: 'claude.sdk.getContextUsage',
            observedAt: 1,
          },
          model: {
            status: 'available',
            value: 'claude-opus-4-1',
            source: 'claude.sdk.getContextUsage',
            observedAt: 1,
          },
          reasoningEffort: {
            status: 'unavailable',
            reason: 'no_data',
            message: 'Runtime 尚未报告实际推理强度。',
          },
        },
      }
    if (path === '/api/daemon/runtime/usage')
      return {
        body: {
          generatedAt: 1,
          durationMs: 1,
          since: '2026-01-01',
          until: '2026-01-02',
          timezone: 'UTC',
          ccusageVersion: '1',
          sources: [
            { source: 'claude', status: 'unavailable' },
            {
              source: 'deepseekharness',
              status: 'ok',
              totals: {
                inputTokens: 1,
                outputTokens: 2,
                cacheReadTokens: 3,
                cacheCreationTokens: 0,
                totalTokens: 6,
                cacheHitRate: 0.75,
                reasoningTokens: 1,
              },
              daily: [
                {
                  date: '2026-01-01',
                  inputTokens: 1,
                  outputTokens: 2,
                  cacheReadTokens: 3,
                  cacheCreationTokens: 0,
                  totalTokens: 6,
                  cacheHitRate: 0.75,
                  callCount: 1,
                },
              ],
              models: [
                {
                  model: 'deepseek-v4-flash',
                  inputTokens: 1,
                  outputTokens: 2,
                  cacheReadTokens: 3,
                  cacheCreationTokens: 0,
                  totalTokens: 6,
                  cacheHitRate: 0.75,
                },
              ],
              callCount: 1,
            },
          ],
          taskUsage: [],
          attribution: {
            matchedSessions: 0,
            totalSessions: 0,
            matchedTokens: 0,
            totalSessionTokens: 0,
            sessionTokenCoverage: null,
          },
          warnings: ['deepseekharness: 1 条 assistant 消息缺少 usage，已跳过'],
        },
      }
    return {
      status: 404,
      body: { code: 'MethodNotFound', message: 'missing' },
    }
  }
  daemon = createServer(async (req, res) => {
    const chunks: Buffer[] = []
    for await (const chunk of req) chunks.push(Buffer.from(chunk))
    const body = JSON.parse(Buffer.concat(chunks).toString() || '{}')
    calls.push({
      path: req.url ?? '',
      body,
      requestId: req.headers['x-request-id'] as string,
    })
    const result = await daemonHandler(req.url ?? '', body)
    res.writeHead(result.status ?? 200, {
      'content-type': result.raw ? 'text/markdown' : 'application/json',
      ...result.headers,
    })
    res.end(result.raw ? String(result.body) : JSON.stringify(result.body))
  })
  await new Promise<void>((resolve) => daemon.listen(0, '127.0.0.1', resolve))
  const da = daemon.address()
  if (!da || typeof da === 'string') throw new Error('daemon address')
  daemonBase = `http://127.0.0.1:${da.port}`

  target = await openTestDatabase('transient_proxy')
  db = target.database
  humanToken = await seedHumanSession(db, 'transient-proxy')
  await target.client.query(
    `INSERT INTO "computers" ("id","ownerUserId","name","instanceId","tokenHash","createdAt","updatedAt") VALUES (1,1,'C1',$1,$2,1,1),(2,1,'C2',NULL,NULL,1,1)`,
    [INSTANCE_ID, computerTokenHash(COMPUTER_TOKEN)],
  )
  setTestDaemonEndpoint(1, daemonBase)
  await target.client.query(
    `INSERT INTO "modelProviders" ("id","ownerUserId","name","apiKey","anthropicUrl","models","createdAt","updatedAt") VALUES (1,1,'Provider 1','key','https://provider.test','[]'::jsonb,1,1)`,
  )
  await target.client.query(
    `INSERT INTO "agents" ("id","name","computerId","providerId","runtimeType","modelApi","createdAt","updatedAt") VALUES (1,'Agent 1',1,1,'claude','anthropic.messages',1,1)`,
  )
  await target.client.query(
    `INSERT INTO "repos" ("id","name","repoType","gitUrl","createdAt","updatedAt") VALUES (1,'Repo 1','git','https://github.com/acme/repo.git',1,1)`,
  )
  await target.client.query(
    `INSERT INTO "tasks" ("id","repoId","title","status","agentIds","executorAgentId","createdAt","updatedAt") VALUES (1,1,'T','open','[1]'::jsonb,1,1,1)`,
  )
  await target.client.query(
    `INSERT INTO "sessions" ("id","taskId","agentId","computerId","desiredState","createdAt","updatedAt") VALUES (1,1,1,1,'active',1,1)`,
  )
  await encryptSeededSecrets(db.orm)
  const deps = createServerDependencies(db, {
    daemonTransport: createTestDaemonTransport(db),
    publicUrl: 'https://center.test',
    daemonTimeoutMs: 500,
  })
  const app = buildApp({ deps, router: createRouter() })
  api = createServer(toNodeHandler(app, deps))
  await new Promise<void>((resolve) => api.listen(0, '127.0.0.1', resolve))
  const address = api.address()
  if (!address || typeof address === 'string') throw new Error('api address')
  base = `http://127.0.0.1:${address.port}`
})
afterEach(async () => {
  delete process.env.BEECODEAI_SERVER_ARTIFACTS_DIR
  await new Promise<void>((resolve) => api.close(() => resolve()))
  await new Promise<void>((resolve) => daemon.close(() => resolve()))
  await target.cleanup()
  rmSync(root, { recursive: true, force: true })
})
async function snapshotDatabase() {
  const tables = ['computers', 'modelProviders', 'agents', 'repos', 'tasks', 'sessions']
  const snapshot: Record<string, unknown[]> = {}
  for (const table of tables) {
    snapshot[table] = await target.query(
      table === 'computers'
        ? 'SELECT "id","name","instanceId","deletedAt","createdAt","updatedAt" FROM "computers" ORDER BY "id"'
        : `SELECT * FROM "${table}" ORDER BY "id"`,
    )
  }
  return snapshot
}

async function rpc(method: string, params: unknown, requestId = 'request-1') {
  const response = await fetch(`${base}/api/${method}`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-request-id': requestId,
      ...humanHeaders(humanToken),
    },
    body: JSON.stringify(params),
  })
  return { response, body: (await response.json()) as Record<string, unknown> }
}

it('validates canonical relations then routes transient calls with exact bodies and no persistence', async () => {
  const before = await snapshotDatabase()
  const cases = [
    [
      'agent/modelOptions',
      { computerId: 1, runtimeType: 'claude' },
      '/api/daemon/agent/modelOptions',
      { runtimeType: 'claude' },
    ],
    [
      'agent/modelOptions',
      { computerId: 1, runtimeType: 'deepseekharness', providerId: 1 },
      '/api/daemon/agent/modelOptions',
      {
        runtimeType: 'deepseekharness',
        providers: [{ id: 1, anthropicUrl: 'https://provider.test', openaiUrl: null }],
      },
    ],
    [
      'antigravity/authStart',
      { computerId: 1, attemptId: '22222222-2222-4222-8222-222222222222' },
      '/api/daemon/antigravity/authStart',
      { attemptId: '22222222-2222-4222-8222-222222222222' },
    ],
    [
      'antigravity/authSubmitCode',
      {
        computerId: 1,
        attemptId: '22222222-2222-4222-8222-222222222222',
        code: 'auth-code',
      },
      '/api/daemon/antigravity/authSubmitCode',
      { attemptId: '22222222-2222-4222-8222-222222222222', code: 'auth-code' },
    ],
    [
      'antigravity/authCancel',
      { computerId: 1, attemptId: '22222222-2222-4222-8222-222222222222' },
      '/api/daemon/antigravity/authCancel',
      { attemptId: '22222222-2222-4222-8222-222222222222' },
    ],
    ['antigravity/authLogout', { computerId: 1 }, '/api/daemon/antigravity/authLogout', {}],
    [
      'codebuddy/authStart',
      {
        computerId: 1,
        attemptId: '22222222-2222-4222-8222-222222222222',
        environment: 'internal',
      },
      '/api/daemon/codebuddy/authStart',
      {
        attemptId: '22222222-2222-4222-8222-222222222222',
        environment: 'internal',
      },
    ],
    [
      'codebuddy/authStatus',
      { computerId: 1, attemptId: '22222222-2222-4222-8222-222222222222' },
      '/api/daemon/codebuddy/authStatus',
      { attemptId: '22222222-2222-4222-8222-222222222222' },
    ],
    [
      'codebuddy/authCancel',
      { computerId: 1, attemptId: '22222222-2222-4222-8222-222222222222' },
      '/api/daemon/codebuddy/authCancel',
      { attemptId: '22222222-2222-4222-8222-222222222222' },
    ],
    [
      'computer/runtimeInstall',
      { id: 1, runtimeType: 'claude' },
      '/api/daemon/runtime/install',
      { runtimeType: 'claude' },
    ],
    ['session/status', { sessionId: 1 }, '/api/daemon/session/status', { sessionIds: [1] }],
    ['session/interrupt', { sessionId: 1 }, '/api/daemon/session/interrupt', { sessionId: 1 }],
    ['session/gitStatus', { sessionId: 1 }, '/api/daemon/session/gitStatus', { sessionId: 1 }],
    [
      'session/contextUsage',
      { sessionId: 1 },
      '/api/daemon/session/contextUsage',
      { sessionId: 1 },
    ],
    ['session/runtimeInfo', { sessionId: 1 }, '/api/daemon/session/runtimeInfo', { sessionId: 1 }],
    ['usage/generate', { computerId: 1, days: 7 }, '/api/daemon/runtime/usage', { days: 7 }],
    ['usage/ccusageStatus', { computerId: 1 }, '/api/daemon/usage/ccusageStatus', {}],
    ['usage/ccusageInstall', { computerId: 1 }, '/api/daemon/usage/ccusageInstall', {}],
  ] as const
  const status = await rpc('computer/status', { id: 1 })
  expect(status.response.status).toBe(200)
  expect(calls.slice(-2)).toMatchObject([
    {
      path: '/api/daemon/computer/verify',
      body: { computerId: 1, instanceId: INSTANCE_ID },
      requestId: 'request-1',
    },
    { path: '/api/daemon/status', body: {}, requestId: 'request-1' },
  ])
  for (const [method, params, path, body] of cases) {
    const result = await rpc(method, params)
    expect(result.response.status, method).toBe(200)
    expect(calls.at(-1), method).toMatchObject({
      path,
      body,
      requestId: 'request-1',
    })
  }
  expect(await snapshotDatabase()).toStrictEqual(before)
})

it('forwards builtinModels.status from the Daemon instead of stripping it', async () => {
  const base = daemonHandler
  daemonHandler = (path, body) => {
    if (path !== '/api/daemon/agent/modelOptions') return base(path, body)
    const response = base(path, body)
    if (response instanceof Promise) throw new Error('unexpected async base handler')
    return {
      ...response,
      body: {
        ...(response.body as Record<string, unknown>),
        builtinModels: {
          supported: true,
          loggedIn: true,
          status: 'not-installed',
          account: null,
          items: [],
          emptyMessage: 'CodeBuddy 未安装或无法启动',
        },
      },
    }
  }
  const result = await rpc('agent/modelOptions', { computerId: 1, runtimeType: 'codebuddy' })
  expect(result.response.status).toBe(200)
  // inbound schema 会剥掉未知字段：status 必须写进 server 契约，否则前端只能拿到 undefined。
  expect(result.body.builtinModels.status).toBe('not-installed')
})

it('passes through the Daemon tools-mode candidates and tolerates an older Daemon without them', async () => {
  const withCandidates = await rpc('agent/modelOptions', {
    computerId: 1,
    runtimeType: 'deepseekharness',
  })
  expect(withCandidates.response.status).toBe(200)
  expect(withCandidates.body.toolsModes).toEqual(['ptc', 'native'])

  const base = daemonHandler
  daemonHandler = (path, body) => {
    if (path !== '/api/daemon/agent/modelOptions') return base(path, body)
    const response = base(path, body)
    if (response instanceof Promise) throw new Error('unexpected async base handler')
    const payload = { ...(response.body as Record<string, unknown>) }
    delete payload.toolsModes
    return { ...response, body: payload }
  }
  const withoutCandidates = await rpc('agent/modelOptions', {
    computerId: 1,
    runtimeType: 'claude',
  })
  expect(withoutCandidates.response.status).toBe(200)
  expect(withoutCandidates.body).not.toHaveProperty('toolsModes')
})

it('forwards a canonical Daemon buildId and omits a malformed optional value', async () => {
  const status = await rpc('computer/status', { id: 1 })
  expect(status.response.status).toBe(200)
  expect(status.body).toEqual({
    ok: true,
    computerId: 1,
    online: true,
    instanceId: INSTANCE_ID,
    buildId: '20260816051456-6a335a4155d9',
    installedBuildId: null,
    latestBuildId: null,
    versions: [],
    upToDate: false,
    platform: null,
    arch: null,
    syncStatus: null,
    lastError: null,
    lastSyncAt: null,
  })

  daemonHandler = (path) =>
    path === '/api/daemon/computer/verify'
      ? { body: { success: true } }
      : {
          body: {
            status: 'ok',
            computerId: 999,
            instanceId: 'diagnostic-only',
            buildId: '20260230051456-6a335a4155d9',
          },
        }
  const malformed = await rpc('computer/status', { id: 1 })
  expect(malformed.response.status).toBe(200)
  expect(malformed.body).toEqual({
    ok: true,
    computerId: 1,
    online: true,
    instanceId: INSTANCE_ID,
    installedBuildId: null,
    latestBuildId: null,
    versions: [],
    upToDate: false,
    platform: null,
    arch: null,
    syncStatus: null,
    lastError: null,
    lastSyncAt: null,
  })
})

it('projects the android daemon platform instead of null', async () => {
  await target.client.query(`UPDATE "computers" SET "platform"=$1,"arch"=$2 WHERE id=1`, [
    'android',
    'arm64',
  ])
  const status = await rpc('computer/status', { id: 1 })
  expect(status.response.status).toBe(200)
  expect(status.body).toMatchObject({ platform: 'android', arch: 'arm64' })
  const get = await rpc('computer/get', { id: 1 })
  expect(get.body).toMatchObject({ platform: 'android', arch: 'arm64' })
})

it('normalizes legacy ccusage source ids from an older Daemon in both usage return branches', async () => {
  const base = daemonHandler
  daemonHandler = (path, body) => {
    const response = base(path, body)
    if (path !== '/api/daemon/runtime/usage') return response
    if (response instanceof Promise) throw new Error('unexpected async base handler')
    const payload = response.body as Record<string, unknown>
    return {
      ...response,
      body: {
        ...payload,
        sources: [
          { source: 'qwen', status: 'unavailable' },
          {
            source: 'kimi',
            status: 'ok',
            totals: {
              inputTokens: 1,
              outputTokens: 1,
              cacheReadTokens: 0,
              cacheCreationTokens: 0,
              totalTokens: 2,
              cacheHitRate: 0.5,
            },
            daily: [],
            models: [],
          },
        ],
        taskUsage: [
          {
            taskId: 1,
            taskTitle: 'fallback',
            agentId: 1,
            agentName: 'fallback',
            runtimeType: 'qwencode',
            sessionCount: 1,
            inputTokens: 1,
            outputTokens: 1,
            cacheReadTokens: 0,
            cacheCreationTokens: 0,
            totalTokens: 2,
            cacheHitRate: 0.5,
          },
        ],
      },
    }
  }

  const result = await rpc('usage/generate', { computerId: 1, days: 7 })
  expect(result.response.status).toBe(200)
  expect((result.body.sources as Array<{ source: string }>).map((source) => source.source)).toEqual(
    ['qwencode', 'kimicode'],
  )
  // taskUsage 非空走 enrich 分支，sources 也必须已归一（旧实现只改早返回会漏这条）。
  expect(result.body.taskUsage).toHaveLength(1)
})

it('usage keeps the report snapshot when the agent row is deleted', async () => {
  const base = daemonHandler
  daemonHandler = (path, body) => {
    const response = base(path, body)
    if (path !== '/api/daemon/runtime/usage') return response
    if (response instanceof Promise) throw new Error('unexpected async base handler')
    const payload = response.body as Record<string, unknown>
    return {
      ...response,
      body: {
        ...payload,
        taskUsage: [
          {
            taskId: 1,
            taskTitle: 'snapshot task',
            agentId: 1,
            agentName: 'Historical Agent',
            runtimeType: 'claude',
            sessionCount: 1,
            inputTokens: 1,
            outputTokens: 1,
            cacheReadTokens: 0,
            cacheCreationTokens: 0,
            totalTokens: 2,
            cacheHitRate: 0.5,
          },
        ],
      },
    }
  }
  await target.client.query('UPDATE "agents" SET "name"=$1, "deletedAt"=1 WHERE "id"=1', [
    'Agent 1 #1',
  ])
  const result = await rpc('usage/generate', { computerId: 1, days: 7 })
  expect(result.response.status).toBe(200)
  const taskUsage = result.body.taskUsage as Array<{ agentName: string }>
  expect(taskUsage[0]?.agentName).toBe('Historical Agent')
})

it('strips unknown session input while rejecting missing relations and offline computers before calls', async () => {
  expect((await rpc('session/gitStatus', { sessionId: 999 })).body.code).toBe('SessionNotFound')
  expect(
    (await rpc('agent/modelOptions', { computerId: 2, runtimeType: 'claude' })).body.code,
  ).toBe('ComputerOffline')
  expect((await rpc('agent/selfTest', { agentId: 999 })).body.code).toBe('ObjectNotFound')
  expect((await rpc('session/interrupt', { sessionId: 1, computerId: 2 })).response.status).toBe(
    200,
  )
  expect(calls).toEqual([
    expect.objectContaining({
      path: '/api/daemon/session/interrupt',
      body: { sessionId: 1 },
    }),
  ])
})

it('rejects status for a soft-deleted computer without probing the daemon', async () => {
  await target.client.query('UPDATE "computers" SET "deletedAt"=1 WHERE "id"=1')
  calls.length = 0
  const result = await rpc('computer/status', { id: 1 })
  expect(result.response.status).toBe(404)
  expect(result.body).toMatchObject({ code: 'ComputerNotFound', data: { computerId: 1 } })
  expect(calls).toEqual([])
})

it('accepts only the two product login sites and routes by the selected computer', async () => {
  calls.length = 0
  const international = await rpc('codebuddy/authStart', {
    computerId: 1,
    attemptId: '22222222-2222-4222-8222-222222222222',
    environment: 'external',
  })
  expect(international.response.status).toBe(200)
  expect(calls).toEqual([
    expect.objectContaining({
      path: '/api/daemon/codebuddy/authStart',
      body: {
        attemptId: '22222222-2222-4222-8222-222222222222',
        environment: 'external',
      },
    }),
  ])

  calls.length = 0
  const invalid = await rpc('codebuddy/authStart', {
    computerId: 1,
    attemptId: '22222222-2222-4222-8222-222222222222',
    environment: 'enterprise',
  })
  expect(invalid.response.status).toBe(400)
  expect(invalid.body.code).toBe('InvalidParams')
  expect(calls).toEqual([])

  // 未知字段 endpoint 被丢弃，仍按 computerId 路由到 daemon。
  const ignoredEndpoint = await rpc('codebuddy/authStart', {
    computerId: 1,
    attemptId: '22222222-2222-4222-8222-222222222222',
    environment: 'internal',
    endpoint: 'https://custom.example.test',
  })
  expect(ignoredEndpoint.response.status).toBe(200)
  expect(calls).toHaveLength(1)
  expect(calls[0]).toMatchObject({
    path: '/api/daemon/codebuddy/authStart',
    body: {
      attemptId: '22222222-2222-4222-8222-222222222222',
      environment: 'internal',
    },
  })

  calls.length = 0
  const offline = await rpc('codebuddy/authStart', {
    computerId: 2,
    attemptId: '22222222-2222-4222-8222-222222222222',
    environment: 'internal',
  })
  expect(offline.body.code).toBe('ComputerOffline')
  expect(calls).toEqual([])
})

it('returns exact active Session status and rejects caller-selected Computer routing', async () => {
  const active = await rpc('session/status', { sessionId: 1 })
  expect(active.response.status).toBe(200)
  expect(active.body).toEqual({
    sessionId: 1,
    runtimePresent: true,
    lastStatus: 'idle',
    workdir: '/srv/exact runtime cwd',
    checkpoint: {
      runtimeType: 'claude',
      runtimeSessionId: 'runtime-1',
      lastConsumedEventId: 12,
      taskId: 1,
      agentId: 1,
    },
  })
  expect(calls.at(-1)).toMatchObject({
    path: '/api/daemon/session/status',
    body: { sessionIds: [1] },
  })

  calls.length = 0
  const forged = await rpc('session/status', { sessionId: 1, computerId: 2 })
  expect(forged.response.status).toBe(200)
  // 传入的 computerId 是未知字段被丢弃；仍按 Session 的权威 computer 路由。
  expect(calls).toHaveLength(1)
  expect(calls[0]).toMatchObject({ path: '/api/daemon/session/status' })
})

it('returns inactive status without workdir and exposes central routing failures', async () => {
  daemonHandler = () => ({
    body: {
      sessions: [
        {
          sessionId: 1,
          runtimePresent: false,
          lastStatus: 'ended',
          checkpoint: null,
        },
      ],
    },
  })
  expect((await rpc('session/status', { sessionId: 1 })).body).toEqual({
    sessionId: 1,
    runtimePresent: false,
    lastStatus: 'ended',
    checkpoint: null,
  })

  calls.length = 0
  expect((await rpc('session/status', { sessionId: 999 })).body.code).toBe('SessionNotFound')
  clearTestDaemonEndpoint(1)
  expect((await rpc('session/status', { sessionId: 1 })).body.code).toBe('ComputerOffline')
  await target.client.query('UPDATE "computers" SET "deletedAt"=10 WHERE "id"=1')
  expect((await rpc('session/status', { sessionId: 1 })).body.code).toBe('ComputerDeleted')
  expect(calls).toEqual([])
})

it('maps a Session status Daemon timeout without retrying', async () => {
  daemonHandler = () => {
    const until = Date.now() + 600
    while (Date.now() < until) {}
    return {
      body: {
        sessions: [{ sessionId: 1, runtimePresent: false, lastStatus: 'ended' }],
      },
    }
  }
  const result = await rpc('session/status', { sessionId: 1 })
  expect(result.response.status).toBe(504)
  expect(result.body.code).toBe('OutcomeUnknown')
  expect(calls).toHaveLength(1)
})

it('uses the shared Daemon timeout for runtimeInfo without a route override', async () => {
  daemonHandler = () =>
    new Promise((resolve) => setTimeout(() => resolve({ body: { items: [] } }), 600))
  const result = await rpc('computer/runtimeInfo', { id: 1 })
  expect(result.response.status).toBe(504)
  expect(result.body.code).toBe('OutcomeUnknown')
  expect(calls).toHaveLength(1)
})

it('forwards the staged engine policy to the Daemon', async () => {
  const engines = [{ type: 'claude', order: 10, compat: { min: null, max: '2.1.289' } }]
  await applyCheckupManifest(db.orm, {
    manifest: { engines, artifactsBaseUrl: 'https://dl2.ezboti.com/beecodeai' },
  })
  daemonHandler = (path) => {
    if (path === '/api/daemon/runtime/runtimeInfo') return { body: { items: [] } }
    if (path === '/api/daemon/runtime/install') return { body: { installing: true } }
    return { body: {} }
  }

  const info = await rpc('computer/runtimeInfo', { id: 1 })
  expect(info.response.status).toBe(200)
  expect(calls.at(-1)?.body).toEqual({ engines })

  const install = await rpc('computer/runtimeInstall', { id: 1, runtimeType: 'claude' })
  expect(install.response.status).toBe(200)
  expect(calls.at(-1)?.body).toEqual({
    runtimeType: 'claude',
    compat: { min: null, max: '2.1.289' },
  })
})

it('forwards the Computer Skill list and SKILL.md body without inventing metadata', async () => {
  daemonHandler = (path) => {
    if (path === '/api/daemon/skill/list')
      return { body: { items: [{ name: 'review', description: '检查改动。' }] } }
    if (path === '/api/daemon/skill/read') {
      const body = '# 代码审查\n'
      return { body, raw: true, headers: { 'content-length': String(Buffer.byteLength(body)) } }
    }
    throw new Error(`unexpected Daemon call: ${path}`)
  }
  expect((await rpc('computer/skillList', { id: 1 })).body).toEqual({
    items: [{ name: 'review', description: '检查改动。' }],
  })
  const response = await fetch(`${base}/api/computer/skillRead`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...humanHeaders(humanToken) },
    body: JSON.stringify({ id: 1, skillName: 'review' }),
  })
  expect(response.status).toBe(200)
  expect(response.headers.get('content-type')).toBe('text/markdown')
  expect(await response.text()).toBe('# 代码审查\n')
})

it('reports an unreachable or mismatched Daemon as offline without reading status', async () => {
  daemonHandler = (path) => {
    if (path === '/api/daemon/computer/verify')
      return {
        status: 409,
        body: {
          code: 'DaemonInstanceMismatch',
          message: 'Daemon instance mismatch',
          data: { expectedInstanceId: 'instance-other', actualInstanceId: INSTANCE_ID },
        },
      }
    throw new Error(`unexpected Daemon call: ${path}`)
  }
  const result = await rpc('computer/status', { id: 1 })
  expect(result.response.status).toBe(200)
  expect(result.body).toMatchObject({
    ok: true,
    computerId: 1,
    online: false,
    installedBuildId: null,
    latestBuildId: null,
    versions: [],
  })
  expect(result.body).not.toHaveProperty('instanceId')
  expect(result.body).not.toHaveProperty('buildId')
  expect(calls.map((call) => call.path)).toEqual(['/api/daemon/computer/verify'])
})

it('rejects Session status responses that do not identify one valid target runtime', async () => {
  for (const body of [
    { sessions: [] },
    {
      sessions: [
        {
          sessionId: 2,
          runtimePresent: true,
          lastStatus: 'idle',
          workdir: '/wrong',
        },
      ],
    },
    { sessions: [{ sessionId: 1, runtimePresent: true, lastStatus: 'idle' }] },
  ]) {
    daemonHandler = () => ({ body })
    const result = await rpc('session/status', { sessionId: 1 })
    expect(result.response.status).toBe(502)
    expect(result.body.code).toBe('InvalidDaemonResponse')
  }
})

it('maps malformed daemon success to 502 and timeout to OutcomeUnknown without retry', async () => {
  daemonHandler = () => ({ body: { supported: true, unexpected: true } })
  const malformed = await rpc('agent/modelOptions', {
    computerId: 1,
    runtimeType: 'claude',
  })
  expect(malformed.response.status).toBe(502)
  expect(malformed.body).toEqual({
    code: 'InvalidDaemonResponse',
    message: '电脑端返回的数据异常，请升级电脑端后重试；仍然失败请联系管理员',
  })
  expect(calls).toHaveLength(1)

  daemonHandler = () => {
    const until = Date.now() + 600
    while (Date.now() < until) {}
    return {
      body: {
        modelApis: ['anthropic.messages'],
        reasoningEfforts: [null],
        builtinModels: {
          supported: false,
          loggedIn: false,
          account: null,
          items: [],
          emptyMessage: '',
        },
      },
    }
  }
  const timeout = await rpc('agent/modelOptions', {
    computerId: 1,
    runtimeType: 'claude',
  })
  expect(timeout.response.status).toBe(504)
  expect(timeout.body.code).toBe('OutcomeUnknown')
  expect(calls).toHaveLength(2)
})

it('preserves any structured Daemon business error without a Server code mirror', async () => {
  daemonHandler = () => ({
    status: 500,
    body: {
      code: 'RuntimeInterruptFailed',
      message: 'Runtime 未能停止当前任务，该 Session 已终止。请重新启动 Session 后重试。',
    },
  })
  const known = await rpc('session/interrupt', { sessionId: 1 })
  expect(known.response.status).toBe(500)
  expect(known.body).toEqual({
    code: 'RuntimeInterruptFailed',
    message: 'Runtime 未能停止当前任务，该 Session 已终止。请重新启动 Session 后重试。',
  })

  daemonHandler = () => ({
    status: 418,
    body: {
      code: 'FutureRuntimeBusinessError',
      message: 'future safe detail',
      data: { runtime: 'future' },
    },
  })
  const unknown = await rpc('session/interrupt', { sessionId: 1 })
  expect(unknown.response.status).toBe(418)
  expect(unknown.body).toEqual({
    code: 'FutureRuntimeBusinessError',
    message: 'future safe detail',
    data: { runtime: 'future' },
  })
})

it.each([
  ['SessionUnavailable', 409],
  ['SessionNotReady', 400],
  ['UsageGenerationInProgress', 409],
] as const)(
  'preserves public Daemon error %s with message, data, and status',
  async (code, status) => {
    daemonHandler = () => ({
      status,
      body: { code, message: `${code} detail`, data: { sessionId: 1, source: 'daemon' } },
    })
    const result = await rpc('session/status', { sessionId: 1 })
    expect(result.response.status).toBe(status)
    expect(result.body).toEqual({
      code,
      message: `${code} detail`,
      data: { sessionId: 1, source: 'daemon' },
    })
  },
)

it('preserves the two installer concurrency and platform errors', async () => {
  for (const code of ['ToolBusy', 'ToolUnsupported']) {
    daemonHandler = () => ({
      status: code === 'ToolBusy' ? 409 : 400,
      body: { code, message: code },
    })
    const result = await rpc('computer/runtimeInstall', {
      id: 1,
      runtimeType: 'claude',
    })
    expect(result.body.code).toBe(code)
  }
})

it('passes through the Daemon InvalidDaemonResponse message unchanged', async () => {
  daemonHandler = (path) => {
    if (path === '/api/daemon/runtime/resource')
      return {
        status: 502,
        body: {
          code: 'InvalidDaemonResponse',
          message: '电脑端返回的数据异常：资源快照校验失败，请升级电脑端后重试',
        },
      }
    return { status: 404, body: { code: 'MethodNotFound', message: 'missing' } }
  }

  const result = await rpc('computer/resource', { id: 1 })

  expect(result.response.status).toBe(502)
  expect(result.body).toEqual({
    code: 'InvalidDaemonResponse',
    message: '电脑端返回的数据异常：资源快照校验失败，请升级电脑端后重试',
  })
})

it('proxies camelCase resource and runtimeInfo responses without schema rejection', async () => {
  daemonHandler = (path) => {
    if (path === '/api/daemon/runtime/runtimeInfo')
      return {
        body: {
          items: [
            {
              type: 'claude',
              supportsBuiltinModels: true,
              included: true,
              deliveryLevel: 'required',
              execution: 'externalProduct',
              registered: true,
              availability: 'available',
              installable: true,
              installing: false,
            },
          ],
        },
      }
    if (path === '/api/daemon/runtime/resource')
      return {
        body: {
          isolation: 'noop',
          fallbackReason: 'not-delegated',
          systemMemory: { totalBytes: 1000, availableBytes: 250, usedPercent: 75 },
          systemCpu: { cores: 16, usedPercent: 20.5 },
          guard: {
            psi: { memory: 'unavailable', io: 'unavailable' },
            limits: { cpuCores: 1, memoryHighBytes: 2, memoryMaxBytes: 3 },
          },
          disk: { status: 'unavailable', path: '', error: 'unavailable' },
          btrfs: {
            health: { status: 'not_btrfs', path: '/data/tasks', filesystemType: 'ext4' },
          },
          thermal: { sensors: [] },
          activeSessionCount: 0,
          sessions: [],
          heavyWorkloads: [],
        },
      }
    return {
      status: 404,
      body: { code: 'MethodNotFound', message: 'missing' },
    }
  }

  const runtimeInfo = await rpc('computer/runtimeInfo', { id: 1 })
  expect(runtimeInfo.response.status).toBe(200)
  // 新 daemon 不出 name，Server 出站也不再提供 name
  expect(runtimeInfo.body.items).toMatchObject([{ type: 'claude' }])
  const [observation] = await db.orm
    .select({ states: computers.lastEngineStatesJson })
    .from(computers)
    .where(eq(computers.id, 1))
  expect(observation?.states).toEqual({ claude: 'available' })

  const resource = await rpc('computer/resource', { id: 1 })
  expect(resource.response.status).toBe(200)
  expect(resource.body).toMatchObject({
    fallbackReason: 'not-delegated',
    systemMemory: { totalBytes: 1000, availableBytes: 250, usedPercent: 75 },
    systemCpu: { cores: 16, usedPercent: 20.5 },
    btrfs: { health: { status: 'not_btrfs', filesystemType: 'ext4' } },
    guard: { limits: { memoryMaxBytes: 3 } },
  })
  expect(calls.find((call) => call.path.endsWith('/runtime/runtimeInfo'))?.body).toEqual({})
  expect(calls.find((call) => call.path.endsWith('/runtime/resource'))?.body).toEqual({})
})

it('normalizes the legacy kebab activity status from an old Daemon', async () => {
  daemonHandler = (path) => {
    if (path === '/api/daemon/runtime/resource')
      return {
        body: {
          isolation: 'noop',
          fallbackReason: null,
          guard: {
            psi: { memory: 'unavailable', io: 'unavailable' },
            limits: { cpuCores: 1, memoryHighBytes: 2, memoryMaxBytes: 3 },
          },
          disk: { status: 'unavailable', path: '', error: 'unavailable' },
          btrfs: { health: { status: 'not_btrfs', path: '/data/tasks' } },
          thermal: { sensors: [] },
          activeSessionCount: 1,
          sessions: [
            {
              sessionId: 1,
              taskId: 1,
              agentId: 1,
              runtimeType: 'claude',
              taskTitle: null,
              agentName: null,
              isolation: 'noop',
              cpu: { cores: 0, quotaCores: 1, throttleRatio: 0 },
              memory: { currentBytes: 0, peakBytes: 0, maxBytes: 1, oomKilled: false },
              io: { readBps: 0, writeBps: 0 },
              pids: { current: 0, max: 1 },
              breaker: { state: 'normal', dimension: null, since: null },
              activity: {
                status: 'turn-running',
                runtimeOutputAgeMs: 100,
                turnAgeMs: 200,
                idleDeadlineMs: null,
              },
            },
          ],
          heavyWorkloads: [],
        },
      }
    return { status: 404, body: { code: 'MethodNotFound', message: 'missing' } }
  }

  const resource = await rpc('computer/resource', { id: 1 })
  expect(resource.response.status).toBe(200)
  expect(resource.body.sessions[0].activity.status).toBe('turn_running')
})

it('keeps the usage report when the daemon exceeds the shared default budget', async () => {
  const original = daemonHandler
  daemonHandler = async (path, body) => {
    if (path === '/api/daemon/runtime/usage' && (body as { days?: number } | null)?.days === 14) {
      await new Promise((resolve) => setTimeout(resolve, 600))
    }
    return original(path, body)
  }

  // 全局 daemonTimeoutMs=500；600ms 的 daemon 只有在 usage/generate 显式 60s 预算下才回 200。
  const result = await rpc('usage/generate', { computerId: 1, days: 14 })
  expect(result.response.status).toBe(200)
})
