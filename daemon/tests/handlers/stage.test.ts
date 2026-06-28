/**
 * handlers/stage.ts 单元测试 — list/get/create/update/delete
 *
 * Mock db 模块以避免依赖真实数据库。
 * mentioned_agent_ids 由后端从 auto_comment 中自动提取，不通过参数传入。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { StageRow } from '../../src/db/stages'

vi.mock('../../src/db/stages.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/db/stages.js')>()
  return {
    ...actual,
    listStages: vi.fn(),
    getStage: vi.fn(),
    createStage: vi.fn(),
    updateStage: vi.fn(),
    deleteStage: vi.fn(),
  }
})

vi.mock('../../src/db/database.js', () => ({
  getDatabase: vi.fn(() => ({})),
}))

import { createStage, deleteStage, getStage, listStages, updateStage } from '../../src/db/stages'
import {
  handleStageCreate,
  handleStageDelete,
  handleStageGet,
  handleStageList,
  handleStageUpdate,
} from '../../src/handlers/stage'
import type { HandlerCtx } from '../../src/rpc'
import type { SessionRegistry } from '../../src/session/registry'

function makeCtx(): HandlerCtx {
  return {
    registry: {} as SessionRegistry,
    requestId: 'test-request-id',
  }
}

function makeStage(overrides: Partial<StageRow> = {}): StageRow {
  return {
    id: 'design',
    auto_comment: null,
    mentioned_agent_ids: [],
    boss_only: false,
    created_at: 0,
    updated_at: 0,
    ...overrides,
  }
}

beforeEach(() => {
  vi.clearAllMocks()
})

describe('handleStageList', () => {
  it('returns stages from db', async () => {
    vi.mocked(listStages).mockReturnValue([
      makeStage({ id: 'design' }),
      makeStage({ id: 'develop' }),
    ])
    const r = (await handleStageList(makeCtx(), {})) as Array<{ id: string }>
    expect(r).toHaveLength(2)
    expect(r[0].id).toBe('design')
  })

  it('lets raw db errors bubble to dispatcher', async () => {
    vi.mocked(listStages).mockImplementation(() => {
      throw new Error('db down')
    })
    await expect(handleStageList(makeCtx(), {})).rejects.toThrow('db down')
  })
})

describe('handleStageGet', () => {
  it('missing id → InvalidParams', async () => {
    await expect(handleStageGet(makeCtx(), {})).rejects.toMatchObject({
      code: 'InvalidParams',
    })
  })

  it('not found → StageNotFound', async () => {
    vi.mocked(getStage).mockReturnValue(undefined)
    await expect(handleStageGet(makeCtx(), { id: 'x' })).rejects.toMatchObject({
      code: 'StageNotFound',
    })
  })

  it('returns stage from db', async () => {
    vi.mocked(getStage).mockReturnValue(makeStage({ id: 'design' }))
    const r = (await handleStageGet(makeCtx(), { id: 'design' })) as { id: string }
    expect(r.id).toBe('design')
  })
})

describe('handleStageCreate', () => {
  it('missing id → InvalidParams', async () => {
    await expect(handleStageCreate(makeCtx(), {})).rejects.toMatchObject({
      code: 'InvalidParams',
    })
  })

  it('invalid slug → InvalidParams', async () => {
    await expect(handleStageCreate(makeCtx(), { id: '../bad' })).rejects.toMatchObject({
      code: 'InvalidParams',
    })
  })

  it('duplicate id → StageExists', async () => {
    vi.mocked(createStage).mockImplementation(() => {
      throw Object.assign(new Error('dup'), { code: 'SQLITE_CONSTRAINT_PRIMARYKEY' })
    })
    await expect(handleStageCreate(makeCtx(), { id: 'design' })).rejects.toMatchObject({
      code: 'StageExists',
    })
  })

  it('auto-extracts mentioned_agent_ids from auto_comment', async () => {
    vi.mocked(createStage).mockReturnValue(
      makeStage({
        id: 'design',
        auto_comment: '[@designer](mention://agent/designer) 请开始设计',
        mentioned_agent_ids: ['designer'],
      }),
    )
    const r = (await handleStageCreate(makeCtx(), {
      id: 'design',
      auto_comment: '[@designer](mention://agent/designer) 请开始设计',
    })) as { id: string; auto_comment: string; mentioned_agent_ids: string[] }
    expect(r.id).toBe('design')
    expect(r.auto_comment).toBe('[@designer](mention://agent/designer) 请开始设计')
    expect(r.mentioned_agent_ids).toEqual(['designer'])
    // createStage should be called with extracted agent ids
    expect(createStage).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ mentioned_agent_ids: ['designer'] }),
    )
  })

  it('without auto_comment → empty mentioned_agent_ids', async () => {
    vi.mocked(createStage).mockReturnValue(
      makeStage({ id: 'design', auto_comment: null, mentioned_agent_ids: [] }),
    )
    const r = (await handleStageCreate(makeCtx(), { id: 'design' })) as {
      auto_comment: string | null
      mentioned_agent_ids: string[]
    }
    expect(r.auto_comment).toBeNull()
    expect(r.mentioned_agent_ids).toEqual([])
    expect(createStage).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ mentioned_agent_ids: [] }),
    )
  })

  it('extracts multiple agent ids', async () => {
    vi.mocked(createStage).mockReturnValue(
      makeStage({
        id: 'design',
        auto_comment: '[@dev](mention://agent/dev) [@designer](mention://agent/designer)',
        mentioned_agent_ids: ['dev', 'designer'],
      }),
    )
    await handleStageCreate(makeCtx(), {
      id: 'design',
      auto_comment: '[@dev](mention://agent/dev) [@designer](mention://agent/designer)',
    })
    expect(createStage).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ mentioned_agent_ids: ['dev', 'designer'] }),
    )
  })
})

describe('handleStageUpdate', () => {
  it('missing id → InvalidParams', async () => {
    await expect(handleStageUpdate(makeCtx(), { auto_comment: 'x' })).rejects.toMatchObject({
      code: 'InvalidParams',
    })
  })

  it('empty body → InvalidParams', async () => {
    await expect(handleStageUpdate(makeCtx(), { id: 'design' })).rejects.toMatchObject({
      code: 'InvalidParams',
    })
  })

  it('not found → StageNotFound', async () => {
    vi.mocked(updateStage).mockReturnValue(undefined)
    await expect(
      handleStageUpdate(makeCtx(), { id: 'x', auto_comment: 'new' }),
    ).rejects.toMatchObject({ code: 'StageNotFound' })
  })

  it('returns updated stage', async () => {
    vi.mocked(updateStage).mockReturnValue(makeStage({ id: 'design', auto_comment: 'new comment' }))
    const r = (await handleStageUpdate(makeCtx(), {
      id: 'design',
      auto_comment: 'new comment',
    })) as {
      auto_comment: string
    }
    expect(r.auto_comment).toBe('new comment')
  })

  it('auto-extracts mentioned_agent_ids from auto_comment on update', async () => {
    vi.mocked(updateStage).mockReturnValue(
      makeStage({
        id: 'design',
        auto_comment: '[@dev](mention://agent/dev)',
        mentioned_agent_ids: ['dev'],
      }),
    )
    await handleStageUpdate(makeCtx(), {
      id: 'design',
      auto_comment: '[@dev](mention://agent/dev)',
    })
    expect(updateStage).toHaveBeenCalledWith(
      expect.anything(),
      'design',
      expect.objectContaining({
        auto_comment: '[@dev](mention://agent/dev)',
        mentioned_agent_ids: ['dev'],
      }),
    )
  })

  it('clears mentioned_agent_ids when auto_comment is empty', async () => {
    vi.mocked(updateStage).mockReturnValue(
      makeStage({ id: 'design', auto_comment: '', mentioned_agent_ids: [] }),
    )
    await handleStageUpdate(makeCtx(), {
      id: 'design',
      auto_comment: '',
    })
    expect(updateStage).toHaveBeenCalledWith(
      expect.anything(),
      'design',
      expect.objectContaining({
        auto_comment: '',
        mentioned_agent_ids: [],
      }),
    )
  })
})

describe('handleStageDelete', () => {
  it('missing id → InvalidParams', async () => {
    await expect(handleStageDelete(makeCtx(), {})).rejects.toMatchObject({
      code: 'InvalidParams',
    })
  })

  it('not found → StageNotFound', async () => {
    vi.mocked(deleteStage).mockReturnValue(false)
    await expect(handleStageDelete(makeCtx(), { id: 'x' })).rejects.toMatchObject({
      code: 'StageNotFound',
    })
  })

  it('success returns deleted:true', async () => {
    vi.mocked(deleteStage).mockReturnValue(true)
    const r = await handleStageDelete(makeCtx(), { id: 'design' })
    expect(r).toEqual({ deleted: true })
  })
})
