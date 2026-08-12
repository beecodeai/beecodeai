import { beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('../../src/db/database.js', () => ({ getDatabase: vi.fn(() => ({})) }))
vi.mock('../../src/services/agent-memory.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/services/agent-memory.js')>()
  return {
    ...actual,
    listAgentMemoryState: vi.fn(),
    addAgentMemories: vi.fn(),
    reinforceAgentMemories: vi.fn(),
    editAgentMemory: vi.fn(),
    forgetAgentMemories: vi.fn(),
    restoreAgentMemories: vi.fn(),
    purgeAgentMemories: vi.fn(),
  }
})

import {
  handleMemoryAdd,
  handleMemoryEdit,
  handleMemoryForget,
  handleMemoryList,
  handleMemoryPurge,
  handleMemoryReinforce,
  handleMemoryRestore,
} from '../../src/handlers/memory.js'
import type { HandlerCtx } from '../../src/rpc.js'
import * as service from '../../src/services/agent-memory.js'
import type { SessionRegistry } from '../../src/session/registry.js'

const state = {
  effective_context: { capacity_chars: 8000, used_chars: 2 },
  memories: [
    {
      id: 1,
      agent_id: 'a1',
      content: '记忆',
      maintained_by: 'agent' as const,
      created_task_id: 't1',
      last_used_task_id: null,
      last_activated_at: 1,
      created_at: 1,
      updated_at: 1,
      deleted_at: null,
      status: 'active' as const,
      rank: 1,
      content_chars: 2,
    },
  ],
}

const mutationState = { affected_memory_ids: [1], ...state }
const ctx: HandlerCtx = { registry: {} as SessionRegistry, requestId: 'r1' }

beforeEach(() => {
  vi.clearAllMocks()
  vi.mocked(service.listAgentMemoryState).mockReturnValue(state)
  vi.mocked(service.addAgentMemories).mockReturnValue(mutationState)
  vi.mocked(service.reinforceAgentMemories).mockReturnValue(mutationState)
  vi.mocked(service.editAgentMemory).mockReturnValue(mutationState)
  vi.mocked(service.forgetAgentMemories).mockReturnValue(mutationState)
  vi.mocked(service.restoreAgentMemories).mockReturnValue(mutationState)
  vi.mocked(service.purgeAgentMemories).mockReturnValue(mutationState)
})

describe('Memory handlers', () => {
  it('list 传递 include_forgotten 并返回统一状态模型', async () => {
    await expect(
      handleMemoryList(ctx, { agent_id: 'a1', include_forgotten: true }),
    ).resolves.toEqual(state)
    expect(service.listAgentMemoryState).toHaveBeenCalledWith({}, 'a1', {
      includeForgotten: true,
    })
  })

  it('add 将 wire actor 和批量正文传入领域服务', async () => {
    await expect(
      handleMemoryAdd(ctx, {
        agent_id: 'a1',
        contents: ['一', '二'],
        author_type: 'agent',
        author_id: 'a1',
        author_task_id: 't1',
      }),
    ).resolves.toEqual(mutationState)
    expect(service.addAgentMemories).toHaveBeenCalledWith(
      {},
      expect.objectContaining({
        agentId: 'a1',
        contents: ['一', '二'],
        actor: { author_type: 'agent', author_id: 'a1', author_task_id: 't1' },
      }),
    )
  })

  it('所有写动作注册清晰的独立入口', async () => {
    const actor = { author_type: 'human' as const }
    await handleMemoryReinforce(ctx, {
      agent_id: 'a1',
      ids: [1],
      author_type: 'agent',
      author_id: 'a1',
      author_task_id: 't1',
    })
    await handleMemoryEdit(ctx, { agent_id: 'a1', id: 1, content: '改', ...actor })
    await handleMemoryForget(ctx, { agent_id: 'a1', ids: [1], ...actor })
    await handleMemoryRestore(ctx, { agent_id: 'a1', ids: [1], ...actor })
    await handleMemoryPurge(ctx, { agent_id: 'a1', ids: [1], ...actor })
    expect(service.reinforceAgentMemories).toHaveBeenCalledOnce()
    expect(service.editAgentMemory).toHaveBeenCalledOnce()
    expect(service.forgetAgentMemories).toHaveBeenCalledOnce()
    expect(service.restoreAgentMemories).toHaveBeenCalledOnce()
    expect(service.purgeAgentMemories).toHaveBeenCalledOnce()
  })

  it('Agent 写操作缺少 Task 上下文时在 wire 边界拒绝', async () => {
    await expect(
      handleMemoryAdd(ctx, {
        agent_id: 'a1',
        contents: ['记忆'],
        author_type: 'agent',
        author_id: 'a1',
      }),
    ).rejects.toMatchObject({ code: 'InvalidParams' })
    expect(service.addAgentMemories).not.toHaveBeenCalled()
  })
})
