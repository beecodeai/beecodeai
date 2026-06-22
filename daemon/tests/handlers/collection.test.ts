/**
 * handlers/collection.ts 单元测试 — list/get/create/update/delete
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { CollectionRow } from '../../src/db/collections'

vi.mock('../../src/db/collections.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/db/collections.js')>()
  return {
    ...actual,
    listCollections: vi.fn(),
    getCollection: vi.fn(),
    createCollection: vi.fn(),
    updateCollection: vi.fn(),
    deleteCollection: vi.fn(),
  }
})

vi.mock('../../src/db/database.js', () => ({
  getDatabase: vi.fn(() => ({})),
}))

import {
  createCollection,
  deleteCollection,
  getCollection,
  listCollections,
  updateCollection,
} from '../../src/db/collections'
import {
  handleCollectionCreate,
  handleCollectionDelete,
  handleCollectionGet,
  handleCollectionList,
  handleCollectionUpdate,
} from '../../src/handlers/collection'
import type { HandlerCtx } from '../../src/rpc'
import type { SessionRegistry } from '../../src/session/registry'

function makeCtx(): HandlerCtx {
  return {
    registry: {} as SessionRegistry,
    requestId: 'test-request-id',
  }
}

function makeCollection(overrides: Partial<CollectionRow> = {}): CollectionRow {
  return {
    id: 2,
    name: '测试清单',
    repo_ids: [],
    order: 0,
    created_at: 0,
    updated_at: 0,
    ...overrides,
  }
}

beforeEach(() => {
  vi.clearAllMocks()
})

describe('handleCollectionList', () => {
  it('returns collections', async () => {
    vi.mocked(listCollections).mockReturnValue([makeCollection({ id: 2 })])
    const r = (await handleCollectionList(makeCtx(), {})) as CollectionRow[]
    expect(r).toHaveLength(1)
    expect(r[0].id).toBe(2)
  })

  it('lets raw db errors bubble to dispatcher', async () => {
    vi.mocked(listCollections).mockImplementation(() => {
      throw new Error('db')
    })
    await expect(handleCollectionList(makeCtx(), {})).rejects.toThrow('db')
  })
})

describe('handleCollectionGet', () => {
  it('missing id → InvalidParams', async () => {
    await expect(handleCollectionGet(makeCtx(), {})).rejects.toMatchObject({
      code: 'InvalidParams',
    })
  })

  it('not found → CollectionNotFound', async () => {
    vi.mocked(getCollection).mockReturnValue(undefined)
    await expect(handleCollectionGet(makeCtx(), { id: 999 })).rejects.toMatchObject({
      code: 'CollectionNotFound',
    })
  })

  it('returns collection from db', async () => {
    vi.mocked(getCollection).mockReturnValue(makeCollection({ id: 2, name: '测试清单' }))
    const r = (await handleCollectionGet(makeCtx(), { id: 2 })) as CollectionRow
    expect(r.id).toBe(2)
    expect(r.name).toBe('测试清单')
  })
})

describe('handleCollectionCreate', () => {
  it('missing name → InvalidParams', async () => {
    await expect(handleCollectionCreate(makeCtx(), {})).rejects.toMatchObject({
      code: 'InvalidParams',
    })
  })

  it('empty name → InvalidParams', async () => {
    await expect(handleCollectionCreate(makeCtx(), { name: '' })).rejects.toMatchObject({
      code: 'InvalidParams',
    })
  })

  it('success returns collection', async () => {
    vi.mocked(createCollection).mockReturnValue(makeCollection({ id: 2, name: '新清单' }))
    const r = (await handleCollectionCreate(makeCtx(), { name: '新清单' })) as CollectionRow
    expect(r.id).toBe(2)
    expect(r.name).toBe('新清单')
  })

  it('with repo_ids', async () => {
    vi.mocked(createCollection).mockReturnValue(
      makeCollection({ id: 2, name: '项目A', repo_ids: ['repo1', 'repo2'] }),
    )
    const r = (await handleCollectionCreate(makeCtx(), {
      name: '项目A',
      repo_ids: ['repo1', 'repo2'],
    })) as CollectionRow
    expect(r.repo_ids).toEqual(['repo1', 'repo2'])
  })
})

describe('handleCollectionUpdate', () => {
  it('missing id → InvalidParams', async () => {
    await expect(handleCollectionUpdate(makeCtx(), { name: '新名称' })).rejects.toMatchObject({
      code: 'InvalidParams',
    })
  })

  it('empty body → InvalidParams', async () => {
    await expect(handleCollectionUpdate(makeCtx(), { id: 2 })).rejects.toMatchObject({
      code: 'InvalidParams',
    })
  })

  it('not found → CollectionNotFound', async () => {
    vi.mocked(updateCollection).mockReturnValue(undefined)
    await expect(
      handleCollectionUpdate(makeCtx(), { id: 999, name: '新名称' }),
    ).rejects.toMatchObject({
      code: 'CollectionNotFound',
    })
  })

  it('returns updated collection', async () => {
    vi.mocked(updateCollection).mockReturnValue(makeCollection({ id: 2, name: '更新后' }))
    const r = (await handleCollectionUpdate(makeCtx(), { id: 2, name: '更新后' })) as CollectionRow
    expect(r.name).toBe('更新后')
  })
})

describe('handleCollectionDelete', () => {
  it('missing id → InvalidParams', async () => {
    await expect(handleCollectionDelete(makeCtx(), {})).rejects.toMatchObject({
      code: 'InvalidParams',
    })
  })

  it('not found → CollectionNotFound', async () => {
    vi.mocked(deleteCollection).mockReturnValue(false)
    await expect(handleCollectionDelete(makeCtx(), { id: 999 })).rejects.toMatchObject({
      code: 'CollectionNotFound',
    })
  })

  it('success returns deleted:true', async () => {
    vi.mocked(deleteCollection).mockReturnValue(true)
    const r = await handleCollectionDelete(makeCtx(), { id: 2 })
    expect(r).toEqual({ deleted: true })
  })
})
