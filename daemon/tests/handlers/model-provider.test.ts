/**
 * handlers/model-provider.ts 单元测试 — CRUD + sync
 *
 * Mock db 模块和 fs 模块以避免依赖真实数据库和文件系统。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'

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
