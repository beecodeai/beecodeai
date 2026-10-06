import { createServer, type Server } from 'node:http'
import { sql as rawSql } from 'drizzle-orm'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { openDatabase, type ServerDatabase } from '../../src/db/database.js'
import { registerProviderRoutes } from '../../src/provider-routes.js'
import type { HandlerCtx, RpcHandler } from '../../src/rpc.js'
import { createSecretBox } from '../../src/secret-box.js'
import { registerTransientRoutes } from '../../src/transient-routes.js'
import { createTestDatabase, type TestDatabase } from '../fixtures/postgres.js'

const handlers = new Map<string, RpcHandler>()
for (const register of [registerTransientRoutes, registerProviderRoutes])
  register((method, handler) => handlers.set(method, handler))

let target: TestDatabase
let database: ServerDatabase
let ctx: HandlerCtx
let upstream: Server
let baseUrl: string
let calls: Array<{ path: string; headers: Record<string, string | string[] | undefined> }>

async function rpc(method: string, params: Record<string, unknown> = {}) {
  const handler = handlers.get(method)
  if (!handler) throw new Error(`Missing handler: ${method}`)
  return handler(ctx, params) as Promise<Record<string, unknown>>
}

async function failure(promise: Promise<unknown>) {
  return promise.then(
    () => null,
    (error: { code?: string }) => error,
  )
}

function chatResponse() {
  return {
    id: 'c',
    object: 'chat.completion',
    created: 1,
    model: 'o',
    choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', content: '收到' } }],
    usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
  }
}

beforeAll(async () => {
  target = await createTestDatabase('beecodeai_t43734_reveal')
  database = await openDatabase(target.appUrl)
  await database.orm.execute(
    rawSql`INSERT INTO "users" ("id","email","displayName","status","passwordHash","isSuperAdmin","createdAt","updatedAt") VALUES (1,'owner@example.test','Owner','active','hash',false,1,1)`,
  )
  await database.orm.execute(
    rawSql`INSERT INTO "users" ("id","email","displayName","status","passwordHash","isSuperAdmin","createdAt","updatedAt") VALUES (99,'other@example.test','Other','active','hash',false,1,1)`,
  )
  ctx = {
    deps: {
      db: database,
      secretBox: createSecretBox('reveal-01-test-secret'),
      internalUrl: 'http://server.test:9630',
      daemonClient: { health: async () => ({ computerId: 1 }) },
      coordinator: { enqueueComputer() {}, enqueueSession() {} },
      committedChanges: {
        transaction: (
          orm: ServerDatabase['orm'],
          fn: (tx: unknown, changes: unknown) => Promise<unknown>,
        ) => orm.transaction((tx) => fn(tx, {})),
      },
    } as unknown as HandlerCtx['deps'],
    requestId: 'reveal-01-test',
    humanPrincipal: { audience: 'human', userId: 1, authSessionId: 1 },
  }
})

beforeEach(async () => {
  calls = []
  upstream = createServer(async (req, res) => {
    for await (const _chunk of req) {
      // consume the body before replying
    }
    calls.push({ path: req.url ?? '', headers: req.headers })
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify(chatResponse()))
  })
  await new Promise<void>((resolve) => upstream.listen(0, '127.0.0.1', resolve))
  const address = upstream.address()
  if (!address || typeof address === 'string') throw new Error('upstream address')
  baseUrl = `http://127.0.0.1:${address.port}`
})

afterEach(async () => new Promise<void>((resolve) => upstream.close(() => resolve())))

afterAll(async () => {
  await database.close()
  await target.drop()
})

describe('REVEAL-01 provider reveal and selfTest by providerId', () => {
  it('modelProvider/reveal 返回库存密钥，get 只回 hasApiKey', async () => {
    const created = await rpc('modelProvider/create', {
      name: 'P',
      apiKey: 'stored-secret',
      openaiUrl: `${baseUrl}/v1`,
      models: [{ id: 'm' }],
    })
    const detail = await rpc('modelProvider/get', { id: created.id })
    expect(detail).not.toHaveProperty('apiKey')
    expect(detail.hasApiKey).toBe(true)
    const revealed = await rpc('modelProvider/reveal', { id: created.id })
    expect(revealed).toMatchObject({ id: created.id, apiKey: 'stored-secret', hasApiKey: true })
  })

  it('selfTest providerId 用库存密钥，密钥不出服务端', async () => {
    const created = await rpc('modelProvider/create', {
      name: 'S',
      apiKey: 'stored-secret',
      openaiUrl: `${baseUrl}/v1`,
      models: [{ id: 'm' }],
    })
    const result = await rpc('modelProvider/selfTest', {
      providerId: created.id,
      anthropicUrl: null,
      openaiUrl: `${baseUrl}/v1`,
      isSupportResponsesApi: false,
      modelId: 'o',
    })
    expect(calls.length).toBeGreaterThan(0)
    expect(calls[0].headers.authorization).toBe('Bearer stored-secret')
    expect(JSON.stringify(result)).not.toContain('stored-secret')
  })

  it('selfTest 的 apiKey 与 providerId 必须恰好一个', async () => {
    const created = await rpc('modelProvider/create', {
      name: 'Both',
      apiKey: 'stored-secret',
      openaiUrl: `${baseUrl}/v1`,
      models: [{ id: 'm' }],
    })
    const error = await failure(
      rpc('modelProvider/selfTest', {
        apiKey: 'explicit',
        providerId: created.id,
        anthropicUrl: null,
        openaiUrl: `${baseUrl}/v1`,
        isSupportResponsesApi: false,
        modelId: 'o',
      }),
    )
    expect(error?.code).toBe('InvalidParams')
  })

  it('selfTest providerId 非 owner 拒绝', async () => {
    const principal = ctx.humanPrincipal as unknown as { userId: number }
    principal.userId = 99
    const created = await rpc('modelProvider/create', {
      name: 'Other',
      apiKey: 'other-secret',
      openaiUrl: `${baseUrl}/v1`,
      models: [{ id: 'm' }],
    })
    principal.userId = 1
    const error = await failure(
      rpc('modelProvider/selfTest', {
        providerId: created.id,
        anthropicUrl: null,
        openaiUrl: `${baseUrl}/v1`,
        isSupportResponsesApi: false,
        modelId: 'o',
      }),
    )
    expect(error?.code).toBe('PermissionDenied')
  })

  it('create 空串 URL 归一为 null', async () => {
    const created = await rpc('modelProvider/create', {
      name: 'EmptyUrl',
      apiKey: 'k',
      anthropicUrl: baseUrl,
      openaiUrl: '',
      models: [{ id: 'm' }],
    })
    expect(created.openaiUrl).toBeNull()
    expect(created.anthropicUrl).toBe(baseUrl)
  })

  it('create 非法 URL 返回 InvalidParams 而不是抛异常', async () => {
    const error = await failure(
      rpc('modelProvider/create', {
        name: 'BadUrl',
        apiKey: 'k',
        openaiUrl: 'not-a-url',
        models: [{ id: 'm' }],
      }),
    )
    expect(error?.code).toBe('InvalidParams')
  })

  it('selfTest 非法 URL 返回 InvalidParams', async () => {
    const error = await failure(
      rpc('modelProvider/selfTest', {
        apiKey: 'k',
        anthropicUrl: null,
        openaiUrl: 'not-a-url',
        isSupportResponsesApi: false,
        modelId: 'o',
      }),
    )
    expect(error?.code).toBe('InvalidParams')
  })
})
