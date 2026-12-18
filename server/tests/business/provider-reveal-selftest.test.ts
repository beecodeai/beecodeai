import { eq, sql as rawSql } from 'drizzle-orm'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { computerTokenHash } from '../../src/computer-token.js'
import { openDatabase, type ServerDatabase } from '../../src/db/database.js'
import { computers } from '../../src/db/schema.js'
import { registerProviderRoutes } from '../../src/provider-routes.js'
import type { HandlerCtx, RpcHandler } from '../../src/rpc.js'
import { createSecretBox } from '../../src/secret-box.js'
import { registerTransientRoutes } from '../../src/transient-routes.js'
import {
  createTestDatabase,
  seedTestTeamDefaults,
  type TestDatabase,
} from '../fixtures/postgres.js'
import { encryptSeededSecrets } from '../fixtures/secrets.js'

const handlers = new Map<string, RpcHandler>()
for (const register of [registerTransientRoutes, registerProviderRoutes])
  register((method, handler) => handlers.set(method, handler))

const PROVIDER_URL = 'http://127.0.0.1:11434'
const OK_RESULT = {
  results: [
    { modelApi: 'openai.chat', modelId: 'o', status: 'success', latencyMs: 1, reply: '收到' },
  ],
}

let target: TestDatabase
let database: ServerDatabase
let ctx: HandlerCtx
let transientCalls: Array<{ computerId: number; action: string; body: Record<string, unknown> }>
let selfTestResult: Record<string, unknown> = OK_RESULT
let probeResult: Record<string, unknown> = { ok: true, latencyMs: 1 }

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

beforeAll(async () => {
  target = await createTestDatabase('beecodeai_t43734_reveal')
  database = await openDatabase(target.appUrl)
  await seedTestTeamDefaults(database)
  await database.orm.execute(
    rawSql`INSERT INTO "users" ("id","account","displayName","status","passwordHash","isSuperAdmin","createdAt","updatedAt") VALUES (1,'owner@example.test','Owner','active','hash',false,1,1)`,
  )
  await database.orm.execute(
    rawSql`INSERT INTO "users" ("id","account","displayName","status","passwordHash","isSuperAdmin","createdAt","updatedAt") VALUES (99,'other@example.test','Other','active','hash',false,1,1)`,
  )
  await database.orm.execute(
    rawSql`INSERT INTO "computers" ("id","ownerUserId","name","tokenHash","createdAt","updatedAt") VALUES (1,1,'C1',${computerTokenHash('1.AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA')},1,1)`,
  )
  await encryptSeededSecrets(database.orm)
  ctx = {
    deps: {
      db: database,
      secretBox: createSecretBox('reveal-01-test-secret'),
      internalUrl: 'http://server.test:9630',
      daemonClient: {
        health: async () => ({ computerId: 1 }),
        transient: async (computerId: number, action: string, body: unknown) => {
          transientCalls.push({ computerId, action, body: body as Record<string, unknown> })
          return action === 'runtime/probe' ? probeResult : selfTestResult
        },
      },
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

beforeEach(() => {
  transientCalls = []
  selfTestResult = OK_RESULT
  probeResult = { ok: true, latencyMs: 1 }
})

async function lastModelTestStatus(): Promise<string | null> {
  const [row] = await database.orm
    .select({ status: computers.lastModelTestStatus })
    .from(computers)
    .where(eq(computers.id, 1))
  return row?.status ?? null
}

afterAll(async () => {
  await database.close()
  await target.drop()
})

describe('REVEAL-01 provider reveal and selfTest by providerId', () => {
  it('modelProvider/reveal 返回库存密钥，get 只回 hasApiKey', async () => {
    const created = await rpc('modelProvider/create', {
      name: 'P',
      apiKey: 'stored-secret',
      openaiUrl: `${PROVIDER_URL}/v1`,
      models: [{ id: 'm' }],
    })
    const detail = await rpc('modelProvider/get', { id: created.id })
    expect(detail).not.toHaveProperty('apiKey')
    expect(detail.hasApiKey).toBe(true)
    const revealed = await rpc('modelProvider/reveal', { id: created.id })
    expect(revealed).toMatchObject({ id: created.id, apiKey: 'stored-secret', hasApiKey: true })
  })

  it('selfTest 转调选定电脑的 daemon，密钥只下发到该电脑、不出接口响应', async () => {
    const created = await rpc('modelProvider/create', {
      name: 'S',
      apiKey: 'stored-secret',
      openaiUrl: `${PROVIDER_URL}/v1`,
      models: [{ id: 'm' }],
    })
    const result = await rpc('modelProvider/selfTest', {
      computerId: 1,
      providerId: created.id,
      anthropicUrl: null,
      openaiUrl: `${PROVIDER_URL}/v1`,
      isSupportResponsesApi: false,
      modelId: 'o',
    })
    expect(transientCalls).toHaveLength(1)
    expect(transientCalls[0]!.computerId).toBe(1)
    expect(transientCalls[0]!.action).toBe('runtime/providerSelfTest')
    expect(transientCalls[0]!.body).toMatchObject({
      apiKey: 'stored-secret',
      anthropicUrl: null,
      openaiUrl: `${PROVIDER_URL}/v1`,
      isSupportResponsesApi: false,
      modelId: 'o',
    })
    expect(JSON.stringify(result)).not.toContain('stored-secret')
  })

  it('selfTest 写入最后一次模型检测状态：任一成功即 success，全失败为 failed', async () => {
    await rpc('modelProvider/selfTest', {
      computerId: 1,
      apiKey: 'k',
      anthropicUrl: null,
      openaiUrl: `${PROVIDER_URL}/v1`,
      isSupportResponsesApi: false,
      modelId: 'o',
    })
    expect(await lastModelTestStatus()).toBe('success')

    selfTestResult = {
      results: [
        {
          modelApi: 'openai.chat',
          modelId: 'o',
          status: 'failed',
          latencyMs: 1,
          error: { code: 'AuthFailed', message: 'bad key' },
        },
      ],
    }
    await rpc('modelProvider/selfTest', {
      computerId: 1,
      apiKey: 'k',
      anthropicUrl: null,
      openaiUrl: `${PROVIDER_URL}/v1`,
      isSupportResponsesApi: false,
      modelId: 'o',
    })
    expect(await lastModelTestStatus()).toBe('failed')
  })

  it('runtimeProbe 写入最后一次模型检测状态', async () => {
    await rpc('computer/runtimeProbe', { id: 1, runtimeType: 'claude' })
    expect(await lastModelTestStatus()).toBe('success')

    probeResult = { ok: false, code: 'AuthFailed', latencyMs: 1 }
    await rpc('computer/runtimeProbe', { id: 1, runtimeType: 'claude' })
    expect(await lastModelTestStatus()).toBe('failed')
  })

  it('selfTest 的 apiKey 与 providerId 必须恰好一个', async () => {
    const created = await rpc('modelProvider/create', {
      name: 'Both',
      apiKey: 'stored-secret',
      openaiUrl: `${PROVIDER_URL}/v1`,
      models: [{ id: 'm' }],
    })
    const error = await failure(
      rpc('modelProvider/selfTest', {
        computerId: 1,
        apiKey: 'explicit',
        providerId: created.id,
        anthropicUrl: null,
        openaiUrl: `${PROVIDER_URL}/v1`,
        isSupportResponsesApi: false,
        modelId: 'o',
      }),
    )
    expect(error?.code).toBe('InvalidParams')
    expect(transientCalls).toHaveLength(0)
  })

  it('selfTest providerId 非 owner 拒绝', async () => {
    const principal = ctx.humanPrincipal as unknown as { userId: number }
    principal.userId = 99
    const created = await rpc('modelProvider/create', {
      name: 'Other',
      apiKey: 'other-secret',
      openaiUrl: `${PROVIDER_URL}/v1`,
      models: [{ id: 'm' }],
    })
    principal.userId = 1
    const error = await failure(
      rpc('modelProvider/selfTest', {
        computerId: 1,
        providerId: created.id,
        anthropicUrl: null,
        openaiUrl: `${PROVIDER_URL}/v1`,
        isSupportResponsesApi: false,
        modelId: 'o',
      }),
    )
    expect(error?.code).toBe('PermissionDenied')
    expect(transientCalls).toHaveLength(0)
  })

  it('selfTest 非 owner 的 computerId 拒绝', async () => {
    const principal = ctx.humanPrincipal as unknown as { userId: number }
    principal.userId = 99
    const error = await failure(
      rpc('modelProvider/selfTest', {
        computerId: 1,
        apiKey: 'k',
        anthropicUrl: null,
        openaiUrl: `${PROVIDER_URL}/v1`,
        isSupportResponsesApi: false,
        modelId: 'o',
      }),
    )
    principal.userId = 1
    expect(error?.code).toBe('PermissionDenied')
    expect(transientCalls).toHaveLength(0)
  })

  it('create 空串 URL 归一为 null', async () => {
    const created = await rpc('modelProvider/create', {
      name: 'EmptyUrl',
      apiKey: 'k',
      anthropicUrl: PROVIDER_URL,
      openaiUrl: '',
      models: [{ id: 'm' }],
    })
    expect(created.openaiUrl).toBeNull()
    expect(created.anthropicUrl).toBe(PROVIDER_URL)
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

  it('Gemini 协议：geminiUrl 落库与返回，支持仅用 Gemini URL 创建和自检', async () => {
    const created = await rpc('modelProvider/create', {
      name: 'Gemini',
      apiKey: 'gemini-secret',
      geminiUrl: `${PROVIDER_URL}/v1beta`,
      models: [{ id: 'gemini-4-hydrogen' }],
    })
    expect(created).toMatchObject({
      anthropicUrl: null,
      openaiUrl: null,
      geminiUrl: `${PROVIDER_URL}/v1beta`,
      modelApis: ['google.generative-ai'],
    })
    const listed = await rpc('modelProvider/list', {})
    const row = (listed.items as Array<{ id: number; modelApis: string[] }>).find(
      (item) => item.id === created.id,
    )
    expect(row?.modelApis).toEqual(['google.generative-ai'])

    selfTestResult = {
      results: [
        {
          modelApi: 'google.generative-ai',
          modelId: 'gemini-4-hydrogen',
          status: 'success',
          latencyMs: 1,
          reply: '收到',
        },
      ],
    }
    const result = await rpc('modelProvider/selfTest', {
      computerId: 1,
      providerId: created.id,
      anthropicUrl: null,
      openaiUrl: null,
      geminiUrl: `${PROVIDER_URL}/v1beta`,
      isSupportResponsesApi: false,
      modelId: 'gemini-4-hydrogen',
    })
    expect(transientCalls[0]!.body).toMatchObject({
      geminiUrl: `${PROVIDER_URL}/v1beta`,
      anthropicUrl: null,
      openaiUrl: null,
    })
    expect((result.results as Array<{ modelApi: string }>)[0]!.modelApi).toBe(
      'google.generative-ai',
    )

    const updated = await rpc('modelProvider/update', {
      id: created.id,
      geminiUrl: null,
      openaiUrl: `${PROVIDER_URL}/v1`,
    })
    expect(updated).toMatchObject({ geminiUrl: null, modelApis: ['openai.chat'] })
  })

  it('selfTest 非法 URL 返回 InvalidParams', async () => {
    const error = await failure(
      rpc('modelProvider/selfTest', {
        computerId: 1,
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
