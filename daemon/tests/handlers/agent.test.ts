/**
 * handlers/agent.ts 单元测试 — list/get/create/update/delete
 *
 * Mock db 模块以避免依赖真实数据库。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { AgentRow } from '../../src/db/agents'

vi.mock('../../src/db/agents.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/db/agents.js')>()
  return {
    ...actual,
    listAgents: vi.fn(),
    getAgent: vi.fn(),
    createAgent: vi.fn(),
    updateAgent: vi.fn(),
    deleteAgent: vi.fn(),
  }
})

vi.mock('../../src/db/database.js', () => ({
  getDatabase: vi.fn(() => ({})),
}))

vi.mock('node:fs', async () => {
  const actual = await vi.importActual<typeof import('node:fs')>('node:fs')
  return {
    ...actual,
    mkdirSync: vi.fn(),
    rmSync: vi.fn(),
  }
})

import { createAgent, deleteAgent, getAgent, listAgents, updateAgent } from '../../src/db/agents'
import {
  handleAgentCreate,
  handleAgentDelete,
  handleAgentGet,
  handleAgentList,
  handleAgentUpdate,
} from '../../src/handlers/agent'
import type { HandlerCtx } from '../../src/rpc'
import type { SessionRegistry } from '../../src/session/registry'

function makeCtx(): HandlerCtx {
  return {
    registry: {} as SessionRegistry,
    requestId: 'test-request-id',
  }
}

function makeAgent(overrides: Partial<AgentRow> = {}): AgentRow {
  return {
    id: 'a1',
    display_name: 'A1',
    provider_id: 'p',
    description: '',
    runtime_type: 'claude',
    order: null,
    created_at: 0,
    updated_at: 0,
    ...overrides,
  }
}

beforeEach(() => {
  vi.clearAllMocks()
})

describe('handleAgentList', () => {
  it('returns agents from db', async () => {
    vi.mocked(listAgents).mockReturnValue([makeAgent({ id: 'a1' }), makeAgent({ id: 'a2' })])
    const r = (await handleAgentList(makeCtx(), {})) as Array<{ id: string }>
    expect(r).toHaveLength(2)
    expect(r[0].id).toBe('a1')
  })

  it('lets raw db errors bubble to dispatcher (no double-wrap)', async () => {
    vi.mocked(listAgents).mockImplementation(() => {
      throw new Error('db down')
    })
    await expect(handleAgentList(makeCtx(), {})).rejects.toThrow('db down')
  })
})

describe('handleAgentGet', () => {
  it('missing id → InvalidParams', async () => {
    await expect(handleAgentGet(makeCtx(), {})).rejects.toMatchObject({ code: 'InvalidParams' })
  })

  it('not found → AgentNotFound', async () => {
    vi.mocked(getAgent).mockReturnValue(undefined)
    await expect(handleAgentGet(makeCtx(), { id: 'x' })).rejects.toMatchObject({
      code: 'AgentNotFound',
    })
  })

  it('returns agent from db', async () => {
    vi.mocked(getAgent).mockReturnValue(makeAgent({ id: 'a1' }))
    const r = (await handleAgentGet(makeCtx(), { id: 'a1' })) as {
      id: string
    }
    expect(r.id).toBe('a1')
  })
})

describe('handleAgentCreate', () => {
  it('zod fail → InvalidParams', async () => {
    await expect(handleAgentCreate(makeCtx(), { id: '../bad' })).rejects.toMatchObject({
      code: 'InvalidParams',
    })
  })

  it('duplicate id → AgentExists', async () => {
    vi.mocked(createAgent).mockImplementation(() => {
      throw Object.assign(new Error('dup'), { code: 'SQLITE_CONSTRAINT_PRIMARYKEY' })
    })
    await expect(handleAgentCreate(makeCtx(), { id: 'a1' })).rejects.toMatchObject({
      code: 'AgentExists',
    })
  })

  it('success returns created agent', async () => {
    vi.mocked(createAgent).mockReturnValue(makeAgent({ id: 'a1', display_name: 'Hi' }))
    const r = (await handleAgentCreate(makeCtx(), { id: 'a1', display_name: 'Hi' })) as {
      id: string
    }
    expect(r.id).toBe('a1')
  })
})

describe('handleAgentUpdate', () => {
  it('missing id → InvalidParams', async () => {
    await expect(handleAgentUpdate(makeCtx(), { display_name: 'X' })).rejects.toMatchObject({
      code: 'InvalidParams',
    })
  })

  it('empty body → InvalidParams', async () => {
    await expect(handleAgentUpdate(makeCtx(), { id: 'a1' })).rejects.toMatchObject({
      code: 'InvalidParams',
    })
  })

  it('not found → AgentNotFound', async () => {
    vi.mocked(updateAgent).mockReturnValue(undefined)
    await expect(
      handleAgentUpdate(makeCtx(), { id: 'a1', display_name: 'X' }),
    ).rejects.toMatchObject({
      code: 'AgentNotFound',
    })
  })

  it('returns updated agent', async () => {
    vi.mocked(updateAgent).mockReturnValue(makeAgent({ id: 'a1', display_name: 'New' }))
    const r = (await handleAgentUpdate(makeCtx(), { id: 'a1', display_name: 'New' })) as {
      display_name: string
    }
    expect(r.display_name).toBe('New')
  })
})

describe('handleAgentDelete', () => {
  it('missing id → InvalidParams', async () => {
    await expect(handleAgentDelete(makeCtx(), {})).rejects.toMatchObject({ code: 'InvalidParams' })
  })

  it('invalid id type → InvalidParams', async () => {
    await expect(handleAgentDelete(makeCtx(), { id: 123 })).rejects.toMatchObject({
      code: 'InvalidParams',
      message: expect.stringContaining('id'),
    })
  })

  it('not found → AgentNotFound', async () => {
    vi.mocked(deleteAgent).mockReturnValue(false)
    await expect(handleAgentDelete(makeCtx(), { id: 'x' })).rejects.toMatchObject({
      code: 'AgentNotFound',
    })
  })

  it('success returns deleted:true', async () => {
    vi.mocked(deleteAgent).mockReturnValue(true)
    const r = await handleAgentDelete(makeCtx(), { id: 'a1' })
    expect(r).toEqual({ deleted: true })
  })
})
