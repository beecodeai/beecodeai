/**
 * handlers/model-provider.ts 单元测试 — CRUD + sync
 *
 * Mock db 模块和 fs 模块以避免依赖真实数据库和文件系统。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('../../src/db/model-providers.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/db/model-providers.js')>()
  return {
    ...actual,
    listModelProviders: vi.fn(),
    getModelProvider: vi.fn(),
    createModelProvider: vi.fn(),
    updateModelProvider: vi.fn(),
    deleteModelProvider: vi.fn(),
    upsertModelProvider: vi.fn(),
  }
})

vi.mock('../../src/db/database.js', () => ({
  getDatabase: vi.fn(() => ({})),
}))

vi.mock('node:fs/promises', async () => {
  const actual = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises')
  return {
    ...actual,
    readFile: vi.fn(),
  }
})

import { readFile } from 'node:fs/promises'
import {
  createModelProvider,
  deleteModelProvider,
  getModelProvider,
  listModelProviders,
  updateModelProvider,
  upsertModelProvider,
} from '../../src/db/model-providers'
import type { HandlerCtx } from '../../src/rpc'
import type { SessionRegistry } from '../../src/session/registry'

function makeCtx(): HandlerCtx {
  return {
    registry: {} as SessionRegistry,
    requestId: 'test-request-id',
  }
}

function makeProviderRow(overrides: Record<string, unknown> = {}) {
  return {
    id: 'test-provider',
    env: { ANTHROPIC_BASE_URL: 'https://api.example.com', ANTHROPIC_MODEL: 'test-model' },
    order: null,
    created_at: 1781000000000,
    updated_at: 1781000000000,
    ...overrides,
  }
}

beforeEach(() => {
  vi.clearAllMocks()
})

afterEach(() => {
  vi.unstubAllGlobals()
})

// ---------------------------------------------------------------------------
// list
// ---------------------------------------------------------------------------
describe('handleModelProviderList', () => {
  it('returns providers from db', async () => {
    const { handleModelProviderList } = await import('../../src/handlers/model-provider.js')
    vi.mocked(listModelProviders).mockReturnValue([
      makeProviderRow({ id: 'p1' }),
      makeProviderRow({ id: 'p2' }),
    ])
    const r = (await handleModelProviderList(makeCtx(), {})) as Array<{ id: string }>
    expect(r).toHaveLength(2)
    expect(r[0].id).toBe('p1')
  })

  it('returns empty array when no providers', async () => {
    const { handleModelProviderList } = await import('../../src/handlers/model-provider.js')
    vi.mocked(listModelProviders).mockReturnValue([])
    const r = await handleModelProviderList(makeCtx(), {})
    expect(r).toEqual([])
  })
})

// ---------------------------------------------------------------------------
// get
// ---------------------------------------------------------------------------
describe('handleModelProviderGet', () => {
  it('missing id → InvalidParams', async () => {
    const { handleModelProviderGet } = await import('../../src/handlers/model-provider.js')
    await expect(handleModelProviderGet(makeCtx(), {})).rejects.toMatchObject({
      code: 'InvalidParams',
    })
  })

  it('not found → ProviderNotFound', async () => {
    const { handleModelProviderGet } = await import('../../src/handlers/model-provider.js')
    vi.mocked(getModelProvider).mockReturnValue(undefined)
    await expect(handleModelProviderGet(makeCtx(), { id: 'x' })).rejects.toMatchObject({
      code: 'ProviderNotFound',
    })
  })

  it('returns provider from db', async () => {
    const { handleModelProviderGet } = await import('../../src/handlers/model-provider.js')
    vi.mocked(getModelProvider).mockReturnValue(makeProviderRow({ id: 'p1' }))
    const r = (await handleModelProviderGet(makeCtx(), { id: 'p1' })) as { id: string }
    expect(r.id).toBe('p1')
  })
})

// ---------------------------------------------------------------------------
// create
// ---------------------------------------------------------------------------
describe('handleModelProviderCreate', () => {
  it('missing id → InvalidParams', async () => {
    const { handleModelProviderCreate } = await import('../../src/handlers/model-provider.js')
    await expect(handleModelProviderCreate(makeCtx(), {})).rejects.toMatchObject({
      code: 'InvalidParams',
    })
  })

  it('empty id → InvalidParams', async () => {
    const { handleModelProviderCreate } = await import('../../src/handlers/model-provider.js')
    await expect(handleModelProviderCreate(makeCtx(), { id: '' })).rejects.toMatchObject({
      code: 'InvalidParams',
    })
  })

  it('duplicate id → ProviderExists', async () => {
    const { handleModelProviderCreate } = await import('../../src/handlers/model-provider.js')
    vi.mocked(createModelProvider).mockImplementation(() => {
      throw Object.assign(new Error('dup'), { code: 'SQLITE_CONSTRAINT_PRIMARYKEY' })
    })
    await expect(handleModelProviderCreate(makeCtx(), { id: 'p1', env: {} })).rejects.toMatchObject(
      {
        code: 'ProviderExists',
      },
    )
  })

  it('success returns created provider', async () => {
    const { handleModelProviderCreate } = await import('../../src/handlers/model-provider.js')
    vi.mocked(createModelProvider).mockReturnValue(
      makeProviderRow({ id: 'p1', env: { ANTHROPIC_MODEL: 'm1' } }),
    )
    const r = (await handleModelProviderCreate(makeCtx(), {
      id: 'p1',
      env: { ANTHROPIC_MODEL: 'm1' },
    })) as { id: string }
    expect(r.id).toBe('p1')
  })

  it('env defaults to empty object', async () => {
    const { handleModelProviderCreate } = await import('../../src/handlers/model-provider.js')
    vi.mocked(createModelProvider).mockReturnValue(makeProviderRow({ id: 'p1', env: {} }))
    await handleModelProviderCreate(makeCtx(), { id: 'p1' })
    expect(createModelProvider).toHaveBeenCalledWith(expect.anything(), 'p1', {}, undefined)
  })

  it('passes order to createModelProvider', async () => {
    const { handleModelProviderCreate } = await import('../../src/handlers/model-provider.js')
    vi.mocked(createModelProvider).mockReturnValue(makeProviderRow({ id: 'p1', order: 1 }))
    await handleModelProviderCreate(makeCtx(), { id: 'p1', order: 1 })
    expect(createModelProvider).toHaveBeenCalledWith(expect.anything(), 'p1', expect.anything(), 1)
  })
})

// ---------------------------------------------------------------------------
// update
// ---------------------------------------------------------------------------
describe('handleModelProviderUpdate', () => {
  it('missing id → InvalidParams', async () => {
    const { handleModelProviderUpdate } = await import('../../src/handlers/model-provider.js')
    await expect(handleModelProviderUpdate(makeCtx(), {})).rejects.toMatchObject({
      code: 'InvalidParams',
    })
  })

  it('empty body → InvalidParams', async () => {
    const { handleModelProviderUpdate } = await import('../../src/handlers/model-provider.js')
    await expect(handleModelProviderUpdate(makeCtx(), { id: 'p1' })).rejects.toMatchObject({
      code: 'InvalidParams',
    })
  })

  it('not found → ProviderNotFound', async () => {
    const { handleModelProviderUpdate } = await import('../../src/handlers/model-provider.js')
    vi.mocked(updateModelProvider).mockReturnValue(undefined)
    await expect(
      handleModelProviderUpdate(makeCtx(), { id: 'p1', env: { ANTHROPIC_MODEL: 'm1' } }),
    ).rejects.toMatchObject({ code: 'ProviderNotFound' })
  })

  it('returns updated provider', async () => {
    const { handleModelProviderUpdate } = await import('../../src/handlers/model-provider.js')
    vi.mocked(updateModelProvider).mockReturnValue(
      makeProviderRow({ id: 'p1', env: { ANTHROPIC_MODEL: 'new' } }),
    )
    const r = (await handleModelProviderUpdate(makeCtx(), {
      id: 'p1',
      env: { ANTHROPIC_MODEL: 'new' },
    })) as { env: Record<string, string> }
    expect(r.env.ANTHROPIC_MODEL).toBe('new')
  })

  it('passes order to updateModelProvider', async () => {
    const { handleModelProviderUpdate } = await import('../../src/handlers/model-provider.js')
    vi.mocked(updateModelProvider).mockReturnValue(makeProviderRow({ id: 'p1', order: 5 }))
    await handleModelProviderUpdate(makeCtx(), {
      id: 'p1',
      env: { ANTHROPIC_MODEL: 'm1' },
      order: 5,
    })
    expect(updateModelProvider).toHaveBeenCalledWith(expect.anything(), 'p1', expect.anything(), 5)
  })
})

// ---------------------------------------------------------------------------
// delete
// ---------------------------------------------------------------------------
describe('handleModelProviderDelete', () => {
  it('missing id → InvalidParams', async () => {
    const { handleModelProviderDelete } = await import('../../src/handlers/model-provider.js')
    await expect(handleModelProviderDelete(makeCtx(), {})).rejects.toMatchObject({
      code: 'InvalidParams',
    })
  })

  it('not found → ProviderNotFound', async () => {
    const { handleModelProviderDelete } = await import('../../src/handlers/model-provider.js')
    vi.mocked(deleteModelProvider).mockReturnValue(false)
    await expect(handleModelProviderDelete(makeCtx(), { id: 'x' })).rejects.toMatchObject({
      code: 'ProviderNotFound',
    })
  })

  it('success returns deleted:true', async () => {
    const { handleModelProviderDelete } = await import('../../src/handlers/model-provider.js')
    vi.mocked(deleteModelProvider).mockReturnValue(true)
    const r = await handleModelProviderDelete(makeCtx(), { id: 'p1' })
    expect(r).toEqual({ deleted: true })
  })
})

// ---------------------------------------------------------------------------
// sync
// ---------------------------------------------------------------------------
describe('handleModelProviderSync', () => {
  const cccJson = JSON.stringify({
    providers: {
      glm5: { env: { ANTHROPIC_BASE_URL: 'https://api.glm.com', ANTHROPIC_MODEL: 'glm-5' } },
      ds: { env: { ANTHROPIC_BASE_URL: 'https://api.ds.com', ANTHROPIC_MODEL: 'deepseek-v4' } },
    },
    current_provider: 'glm5',
    settings: { env: { DISABLE_TELEMETRY: '1' } },
  })

  it('syncs providers from ccc.json to db', async () => {
    const { handleModelProviderSync } = await import('../../src/handlers/model-provider.js')
    vi.mocked(readFile).mockResolvedValue(cccJson)
    vi.mocked(upsertModelProvider).mockImplementation((_db, id, env) => {
      return makeProviderRow({ id, env })
    })

    const r = (await handleModelProviderSync(makeCtx(), {})) as {
      synced: number
      updated: number
      total: number
    }
    expect(r.total).toBe(2)
    expect(upsertModelProvider).toHaveBeenCalledTimes(2)
  })

  it('ignores settings.env (does not merge)', async () => {
    const { handleModelProviderSync } = await import('../../src/handlers/model-provider.js')
    vi.mocked(readFile).mockResolvedValue(cccJson)
    vi.mocked(upsertModelProvider).mockImplementation((_db, _id, env) => {
      return makeProviderRow({ env })
    })

    await handleModelProviderSync(makeCtx(), {})

    const firstCall = vi.mocked(upsertModelProvider).mock.calls[0]
    const env = firstCall[2] as Record<string, string>
    expect(env.DISABLE_TELEMETRY).toBeUndefined()
  })

  it('ccc.json not found → ConfigNotFound', async () => {
    const { handleModelProviderSync } = await import('../../src/handlers/model-provider.js')
    vi.mocked(readFile).mockRejectedValue(new Error('ENOENT'))
    await expect(handleModelProviderSync(makeCtx(), {})).rejects.toMatchObject({
      code: 'ConfigNotFound',
    })
  })

  it('invalid JSON → ConfigInvalid', async () => {
    const { handleModelProviderSync } = await import('../../src/handlers/model-provider.js')
    vi.mocked(readFile).mockResolvedValue('not json {{{')
    await expect(handleModelProviderSync(makeCtx(), {})).rejects.toMatchObject({
      code: 'ConfigInvalid',
    })
  })

  it('empty providers → total 0', async () => {
    const { handleModelProviderSync } = await import('../../src/handlers/model-provider.js')
    vi.mocked(readFile).mockResolvedValue(JSON.stringify({ providers: {} }))
    vi.mocked(upsertModelProvider).mockImplementation((_db, id, env) => {
      return makeProviderRow({ id, env })
    })

    const r = (await handleModelProviderSync(makeCtx(), {})) as { total: number }
    expect(r.total).toBe(0)
  })

  it('counts existing providers as updated', async () => {
    const { handleModelProviderSync } = await import('../../src/handlers/model-provider.js')
    vi.mocked(readFile).mockResolvedValue(cccJson)
    vi.mocked(upsertModelProvider).mockImplementation((_db, id, env) => {
      return makeProviderRow({ id, env })
    })
    // glm5 exists, ds does not
    vi.mocked(getModelProvider).mockImplementation((_db, id) => {
      if (id === 'glm5') return makeProviderRow({ id: 'glm5' })
      return undefined
    })

    const r = (await handleModelProviderSync(makeCtx(), {})) as {
      synced: number
      updated: number
      total: number
    }
    expect(r.total).toBe(2)
    expect(r.updated).toBe(1)
    expect(r.synced).toBe(1)
  })
})

// ---------------------------------------------------------------------------
// selfTest
// ---------------------------------------------------------------------------
describe('handleModelProviderSelfTest', () => {
  it('sends an OpenAI-compatible request and returns its text reply', async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ choices: [{ message: { content: '收到' } }] }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }),
    )
    vi.stubGlobal('fetch', fetchMock)
    const { handleModelProviderSelfTest } = await import('../../src/handlers/model-provider.js')

    await expect(
      handleModelProviderSelfTest(makeCtx(), {
        env: {
          OPENAI_BASE_URL: 'https://gateway.example.test/v1',
          OPENAI_API_KEY: 'secret-token',
          OPENAI_MODEL: 'example-model[128k]',
        },
      }),
    ).resolves.toEqual({
      results: [
        {
          protocol: 'openai',
          model: 'example-model',
          status: 'success',
          latency_ms: expect.any(Number),
          reply: '收到',
        },
      ],
    })
    const [requestUrl, request] = fetchMock.mock.calls[0] as [string, RequestInit]
    expect(requestUrl).toBe('https://gateway.example.test/v1/chat/completions')
    expect(request.method).toBe('POST')
    expect(new Headers(request.headers).get('authorization')).toBe('Bearer secret-token')
    expect(JSON.parse(request.body as string)).toEqual({
      model: 'example-model',
      messages: [{ role: 'user', content: '请只回复：收到' }],
      max_tokens: 4000,
    })
  })
})

describe('handleModelProviderSelfTest diagnostics', () => {
  it('anthropic 自检请求 {base}/v1/messages，与 Claude Code 实际调用一致', async () => {
    // 自检必须复现 Claude Code 的真实调用路径：Anthropic SDK 对 baseURL 自动追加
    // /v1/messages（探针实测，且 example/deepseek/doubao/glm 等真实 provider 的
    // base 均不含 /v1、在 Claude Code 下可用）。旧实现用自定义 fetch 硬拼 {base}/messages
    // （去掉 /v1），与 Claude Code 不一致，对 new-api 等只认 /v1/messages 的网关会命中
    // 前端 SPA 返回 HTML 而误报（example-kimi-k3 自检报错根因）。
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(
        JSON.stringify({
          id: 'msg_test',
          type: 'message',
          role: 'assistant',
          model: 'claude-compatible',
          content: [
            { type: 'thinking', thinking: 'reasoning', signature: 'signature' },
            { type: 'text', text: '收到' },
          ],
          stop_reason: 'end_turn',
          stop_sequence: null,
          usage: { input_tokens: 1, output_tokens: 1 },
        }),
        {
          status: 200,
          headers: { 'content-type': 'application/json' },
        },
      ),
    )
    vi.stubGlobal('fetch', fetchMock)
    const { handleModelProviderSelfTest } = await import('../../src/handlers/model-provider.js')

    await expect(
      handleModelProviderSelfTest(makeCtx(), {
        env: {
          ANTHROPIC_BASE_URL: 'https://gateway.example.test/anthropic',
          ANTHROPIC_AUTH_TOKEN: 'anthropic-secret',
          ANTHROPIC_MODEL: 'claude-compatible',
        },
      }),
    ).resolves.toMatchObject({
      results: [{ protocol: 'anthropic', status: 'success', reply: '收到' }],
    })
    const [requestUrl, request] = fetchMock.mock.calls[0] as [string, RequestInit]
    expect(requestUrl).toBe('https://gateway.example.test/anthropic/v1/messages')
    expect(new Headers(request.headers).get('x-api-key')).toBe('anthropic-secret')
    expect(new Headers(request.headers).get('anthropic-version')).toBe('2023-06-01')
  })

  it('anthropic 自检不做路径去重：含 /v1 的 base 会与 SDK 一致地产生 /v1/v1', async () => {
    // 与 Claude Code 一致：Anthropic SDK 对已含 /v1 的 base 会拼成 /v1/v1/messages（重复），
    // 因此 ANTHROPIC_BASE_URL 不应含 /v1。自检忠实复现 SDK、不替用户"修正"路径——
    // 含 /v1 的配置在 Claude Code 下同样失败，自检与之保持一致而非静默兼容。
    // 配套已把 UI placeholder 从 https://.../v1 改为不含 /v1 的提示，避免诱导错误配置。
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(
        JSON.stringify({
          id: 'msg_v1',
          type: 'message',
          role: 'assistant',
          model: 'claude-compatible',
          content: [{ type: 'text', text: '收到' }],
          stop_reason: 'end_turn',
          usage: { input_tokens: 1, output_tokens: 1 },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      ),
    )
    vi.stubGlobal('fetch', fetchMock)
    const { handleModelProviderSelfTest } = await import('../../src/handlers/model-provider.js')
    await handleModelProviderSelfTest(makeCtx(), {
      env: {
        ANTHROPIC_BASE_URL: 'https://gateway.example.test/v1',
        ANTHROPIC_AUTH_TOKEN: 'k',
        ANTHROPIC_MODEL: 'claude-compatible',
      },
    })
    const [requestUrl] = fetchMock.mock.calls[0] as [string, RequestInit]
    expect(requestUrl).toBe('https://gateway.example.test/v1/v1/messages')
  })

  it('returns an incomplete result without making a network request', async () => {
    const fetchMock = vi.fn()
    vi.stubGlobal('fetch', fetchMock)
    const { handleModelProviderSelfTest } = await import('../../src/handlers/model-provider.js')

    await expect(
      handleModelProviderSelfTest(makeCtx(), {
        env: { OPENAI_BASE_URL: 'https://gateway.example.test/v1', OPENAI_MODEL: 'missing-key' },
      }),
    ).resolves.toEqual({
      results: [
        expect.objectContaining({
          protocol: 'openai',
          status: 'skipped',
          error: expect.objectContaining({ code: 'IncompleteConfig' }),
        }),
      ],
    })
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('does not expose API keys in upstream error messages', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(
        new Response(JSON.stringify({ error: { message: 'invalid key secret-token' } }), {
          status: 401,
        }),
      ),
    )
    const { handleModelProviderSelfTest } = await import('../../src/handlers/model-provider.js')

    const result = await handleModelProviderSelfTest(makeCtx(), {
      env: {
        OPENAI_BASE_URL: 'https://gateway.example.test/v1',
        OPENAI_API_KEY: 'secret-token',
        OPENAI_MODEL: 'example-model',
      },
    })
    expect(JSON.stringify(result)).not.toContain('secret-token')
    expect(result).toMatchObject({
      results: [
        expect.objectContaining({ error: expect.objectContaining({ code: 'UpstreamError' }) }),
      ],
    })
  })
})

describe('handleModelProviderSelfTest empty configuration', () => {
  it('returns visible incomplete results instead of an empty success set', async () => {
    const { handleModelProviderSelfTest } = await import('../../src/handlers/model-provider.js')
    await expect(handleModelProviderSelfTest(makeCtx(), { env: {} })).resolves.toMatchObject({
      results: [
        { protocol: 'anthropic', status: 'skipped', error: { code: 'IncompleteConfig' } },
        { protocol: 'openai', status: 'skipped', error: { code: 'IncompleteConfig' } },
      ],
    })
  })

  it('preserves a trailing slash in Base URL when locating the resource', async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ choices: [{ message: { content: '收到' } }] }), {
        status: 200,
      }),
    )
    vi.stubGlobal('fetch', fetchMock)
    const { handleModelProviderSelfTest } = await import('../../src/handlers/model-provider.js')
    await handleModelProviderSelfTest(makeCtx(), {
      env: {
        OPENAI_BASE_URL: 'https://gateway.example.test/v1/',
        OPENAI_API_KEY: 'secret',
        OPENAI_MODEL: 'model',
      },
    })
    expect(fetchMock).toHaveBeenCalledWith(
      'https://gateway.example.test/v1/chat/completions',
      expect.anything(),
    )
  })
})

it('redacts API keys echoed by a successful model response', async () => {
  vi.stubGlobal(
    'fetch',
    vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ choices: [{ message: { content: '收到 secret-token' } }] }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }),
    ),
  )
  const { handleModelProviderSelfTest } = await import('../../src/handlers/model-provider.js')
  const result = await handleModelProviderSelfTest(makeCtx(), {
    env: {
      OPENAI_BASE_URL: 'https://gateway.example.test/v1',
      OPENAI_API_KEY: 'secret-token',
      OPENAI_MODEL: 'model',
    },
  })
  expect(JSON.stringify(result)).not.toContain('secret-token')
  expect(result).toMatchObject({ results: [{ reply: '收到 [REDACTED]' }] })
})

it('classifies malformed 2xx JSON as InvalidResponse rather than NetworkError', async () => {
  vi.stubGlobal(
    'fetch',
    vi
      .fn()
      .mockResolvedValue(
        new Response('not json', { status: 200, headers: { 'content-type': 'application/json' } }),
      ),
  )
  const { handleModelProviderSelfTest } = await import('../../src/handlers/model-provider.js')
  await expect(
    handleModelProviderSelfTest(makeCtx(), {
      env: {
        OPENAI_BASE_URL: 'https://gateway.example.test/v1',
        OPENAI_API_KEY: 'secret',
        OPENAI_MODEL: 'model',
      },
    }),
  ).resolves.toMatchObject({
    results: [
      {
        protocol: 'openai',
        status: 'failed',
        error: { code: 'InvalidResponse' },
      },
    ],
  })
})

it('reports the service deadline as Timeout when the SDK receives its abort signal', async () => {
  const timeoutSpy = vi.spyOn(AbortSignal, 'timeout').mockReturnValue(AbortSignal.abort())
  const fetchMock = vi.fn()
  vi.stubGlobal('fetch', fetchMock)
  const { handleModelProviderSelfTest } = await import('../../src/handlers/model-provider.js')

  try {
    await expect(
      handleModelProviderSelfTest(makeCtx(), {
        env: {
          OPENAI_BASE_URL: 'https://gateway.example.test/v1',
          OPENAI_API_KEY: 'secret',
          OPENAI_MODEL: 'model',
        },
      }),
    ).resolves.toMatchObject({
      results: [
        {
          protocol: 'openai',
          status: 'failed',
          error: { code: 'Timeout' },
        },
      ],
    })
    expect(fetchMock).not.toHaveBeenCalled()
  } finally {
    timeoutSpy.mockRestore()
  }
})

it('classifies Anthropic 2xx response without content as InvalidResponse, not NetworkError', async () => {
  // 上游返回 2xx 合法 JSON 但缺 content 字段（真实场景：new-api 对错误路径返回
  // HTML/自家格式，SDK 解析后 content 为 undefined）。旧实现对 undefined 调 .find()
  // 抛 TypeError 落入兜底 NetworkError，消息是 JS 堆栈"Cannot read...reading 'find'"，
  // 完全不可读。修复后应归 InvalidResponse 并保留可读消息。
  vi.stubGlobal(
    'fetch',
    vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ error: { message: 'not found', type: 'new_api_error' } }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }),
    ),
  )
  const { handleModelProviderSelfTest } = await import('../../src/handlers/model-provider.js')
  const result = await handleModelProviderSelfTest(makeCtx(), {
    env: {
      ANTHROPIC_BASE_URL: 'https://gateway.example.test',
      ANTHROPIC_AUTH_TOKEN: 'secret',
      ANTHROPIC_MODEL: 'model',
    },
  })
  expect(result).toMatchObject({
    results: [{ protocol: 'anthropic', status: 'failed', error: { code: 'InvalidResponse' } }],
  })
  expect(JSON.stringify(result)).not.toContain('Cannot read')
})

it('classifies OpenAI 2xx response without choices as InvalidResponse, not NetworkError', async () => {
  vi.stubGlobal(
    'fetch',
    vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ model: 'x' }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }),
    ),
  )
  const { handleModelProviderSelfTest } = await import('../../src/handlers/model-provider.js')
  const result = await handleModelProviderSelfTest(makeCtx(), {
    env: {
      OPENAI_BASE_URL: 'https://gateway.example.test/v1',
      OPENAI_API_KEY: 'secret',
      OPENAI_MODEL: 'model',
    },
  })
  expect(result).toMatchObject({
    results: [{ protocol: 'openai', status: 'failed', error: { code: 'InvalidResponse' } }],
  })
  expect(JSON.stringify(result)).not.toContain('Cannot read')
})
