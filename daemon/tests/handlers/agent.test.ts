/**
 * handlers/agent.ts 单元测试 — list/get/create/update/delete + selfTest
 *
 * Mock db 模块以避免依赖真实数据库。
 */

import { mkdirSync } from 'node:fs'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { AgentRow } from '../../src/db/agents'

const ensureAgentSessionReady = vi.hoisted(() => vi.fn().mockResolvedValue(undefined))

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

vi.mock('../../src/db/repos.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/db/repos.js')>()
  return { ...actual, getRepo: vi.fn(), createRepo: vi.fn() }
})

vi.mock('../../src/db/tasks.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/db/tasks.js')>()
  return { ...actual, createTask: vi.fn(), closeTask: vi.fn() }
})

vi.mock('../../src/db/sessions.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/db/sessions.js')>()
  return { ...actual, listSessions: vi.fn(), closeSession: vi.fn() }
})

vi.mock('../../src/handlers/comment.js', () => ({
  handleCommentCreate: vi.fn(),
}))

vi.mock('../../src/handlers/ws-stream.js', () => ({
  registerTaskEventListener: vi.fn(),
  unregisterTaskEventListener: vi.fn(),
}))

vi.mock('../../src/services/task-session-coordinator.js', () => ({
  getTaskSessionCoordinator: vi.fn((registry) => ({
    ensureAgentSessionReady,
    stopSession: vi.fn((sessionId: string) => registry.close(sessionId)),
  })),
}))

vi.mock('../../src/services/external-agent-delivery.js', () => ({
  runMessageDeliveryScript: vi.fn().mockResolvedValue(undefined),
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
import { createRepo, getRepo } from '../../src/db/repos'
import { closeSession, listSessions } from '../../src/db/sessions'
import { createTask } from '../../src/db/tasks'
import {
  handleAgentCreate,
  handleAgentDelete,
  handleAgentGet,
  handleAgentList,
  handleAgentSelfTest,
  handleAgentTestMessageDelivery,
  handleAgentUpdate,
} from '../../src/handlers/agent'
import { handleCommentCreate } from '../../src/handlers/comment'
import type { HandlerCtx } from '../../src/rpc'
import { runMessageDeliveryScript } from '../../src/services/external-agent-delivery'
import type { SessionRegistry } from '../../src/session/registry'

function makeCtx(overrides: Partial<HandlerCtx> = {}): HandlerCtx {
  return {
    registry: {
      get: vi.fn(),
      close: vi.fn(),
      subscribeProjectedLifecycle: vi.fn(() => () => {}),
    } as unknown as SessionRegistry,
    requestId: 'test-request-id',
    ...overrides,
  }
}

function makeAgent(overrides: Partial<AgentRow> = {}): AgentRow {
  return {
    id: 'a1',
    display_name: 'A1',
    provider_id: 'p',
    builtin_model: '',
    description: '',
    runtime_type: 'claude',
    message_delivery_script: null,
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

  it('creates an external delivery agent with a non-empty message script', async () => {
    vi.mocked(createAgent).mockReturnValue(
      makeAgent({
        id: 'external-reviewer',
        provider_id: '',
        runtime_type: 'external',
        message_delivery_script: 'await fetch("https://example.com")',
      }),
    )

    await handleAgentCreate(makeCtx(), {
      id: 'external-reviewer',
      runtime_type: 'external',
      message_delivery_script: 'await fetch("https://example.com")',
    })

    expect(createAgent).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        id: 'external-reviewer',
        provider_id: '',
        builtin_model: '',
        runtime_type: 'external',
        message_delivery_script: 'await fetch("https://example.com")',
      }),
    )
    expect(mkdirSync).not.toHaveBeenCalled()
  })

  it('rejects external delivery agents without a message script', async () => {
    await expect(
      handleAgentCreate(makeCtx(), {
        id: 'external-reviewer',
        runtime_type: 'external',
      }),
    ).rejects.toMatchObject({ code: 'InvalidParams' })
  })

  it('rejects a message script without external delivery mode', async () => {
    await expect(
      handleAgentCreate(makeCtx(), {
        id: 'local-agent',
        message_delivery_script: 'await fetch("https://example.com")',
      }),
    ).rejects.toMatchObject({ code: 'InvalidParams' })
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

  it('updates the delivery script for an external agent', async () => {
    vi.mocked(getAgent).mockReturnValue(
      makeAgent({
        id: 'external-reviewer',
        runtime_type: 'external',
        message_delivery_script: 'old script',
      }),
    )
    vi.mocked(updateAgent).mockReturnValue(
      makeAgent({
        id: 'external-reviewer',
        runtime_type: 'external',
        message_delivery_script: 'new script',
      }),
    )

    await handleAgentUpdate(makeCtx(), {
      id: 'external-reviewer',
      message_delivery_script: 'new script',
    })

    expect(updateAgent).toHaveBeenCalledWith(
      expect.anything(),
      'external-reviewer',
      expect.objectContaining({ message_delivery_script: 'new script' }),
    )
  })

  it('rejects provider or builtin model updates for an external agent', async () => {
    vi.mocked(getAgent).mockReturnValue(
      makeAgent({ id: 'external-reviewer', runtime_type: 'external', provider_id: '' }),
    )

    await expect(
      handleAgentUpdate(makeCtx(), { id: 'external-reviewer', provider_id: 'provider' }),
    ).rejects.toMatchObject({ code: 'InvalidParams' })
    await expect(
      handleAgentUpdate(makeCtx(), { id: 'external-reviewer', builtin_model: 'model' }),
    ).rejects.toMatchObject({ code: 'InvalidParams' })
  })

  it('rejects delivery script updates for a local agent', async () => {
    vi.mocked(getAgent).mockReturnValue(makeAgent({ id: 'local-agent' }))

    await expect(
      handleAgentUpdate(makeCtx(), {
        id: 'local-agent',
        message_delivery_script: 'new script',
      }),
    ).rejects.toMatchObject({ code: 'InvalidParams' })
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

describe('handleAgentTestMessageDelivery', () => {
  it('rejects an empty script', async () => {
    await expect(
      handleAgentTestMessageDelivery(makeCtx(), { message_delivery_script: '   ' }),
    ).rejects.toMatchObject({ code: 'InvalidParams' })
  })

  it('runs the script with a complete test message', async () => {
    const result = await handleAgentTestMessageDelivery(makeCtx(), {
      message_delivery_script: 'if (!message.id) throw new Error("missing")',
    })

    expect(runMessageDeliveryScript).toHaveBeenCalledWith(
      'if (!message.id) throw new Error("missing")',
      expect.objectContaining({
        id: expect.any(Number),
        content: expect.any(String),
        createdAt: expect.any(String),
        taskId: expect.any(String),
        taskTitle: expect.any(String),
        repoId: expect.any(String),
        authorId: expect.any(String),
      }),
    )
    expect(result).toMatchObject({ ok: true, duration_ms: expect.any(Number) })
  })

  it('returns the script failure for display', async () => {
    vi.mocked(runMessageDeliveryScript).mockRejectedValueOnce(new Error('webhook failed'))

    const result = await handleAgentTestMessageDelivery(makeCtx(), {
      message_delivery_script: 'throw new Error("webhook failed")',
    })

    expect(result).toMatchObject({
      ok: false,
      error: 'webhook failed',
      duration_ms: expect.any(Number),
    })
  })
})

// ─── Self-Test ──────────────────────────────────────────────────────────

describe('handleAgentSelfTest', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    vi.mocked(getAgent).mockReturnValue(
      makeAgent({ id: 'a1', provider_id: 'p1', runtime_type: 'claude' }),
    )
    vi.mocked(getRepo).mockReturnValue(undefined)
    vi.mocked(createRepo).mockReturnValue({
      id: '__system_test__',
      repo_type: 'test',
      git_url: null,
      branch: 'main',
      description: 'system test',
      subdirectory: null,
      local_path: null,
      allow_init_script: false,
      created_at: 0,
      updated_at: 0,
    })
    vi.mocked(createTask).mockReturnValue({
      id: 't1',
      num: 1,
      repo_id: '__system_test__',
      title: '[self-test]',
      status: 'open',
      agent_ids: [],
      paused_agent_ids: [],
      last_event_id: null,
      created_at: 0,
      updated_at: 0,
      closed_at: null,
      is_recurring: false,
      recurrence_rule: null,
      dtstart: null,
      last_triggered_at: null,
      recurring_agent_ids: [],
      next_run_at: null,
      workflow_stage: 'discussing',
      privileged_mode: false,
    } as never)
    vi.mocked(handleCommentCreate).mockResolvedValue({
      id: 1,
      repo_id: '__system_test__',
      task_id: 't1',
      author_id: null,
      author_type: 'human',
      content: 'test',
      created_at: 0,
    })
    vi.mocked(listSessions).mockReturnValue([])
  })

  it('validates the requested Agent before creating any local task', async () => {
    vi.mocked(getAgent).mockReturnValue(undefined)
    await expect(handleAgentSelfTest(makeCtx(), { agent_id: 'missing' })).rejects.toMatchObject({
      code: 'AgentNotFound',
    })
    expect(createTask).not.toHaveBeenCalled()
  })

  it('fails closed after writing the request because only Server ensure may start a Runtime', async () => {
    const result = await handleAgentSelfTest(makeCtx(), { agent_id: 'a1' })
    expect(result).toMatchObject({ ok: false, failure_reason: 'startup_failed' })
    expect(result.error).toContain('Server-managed Daemon Session')
    expect(ensureAgentSessionReady).not.toHaveBeenCalled()
  })

  it('never opens or closes a local Runtime through the legacy coordinator', async () => {
    await handleAgentSelfTest(makeCtx(), { agent_id: 'a1' })
    expect(ensureAgentSessionReady).not.toHaveBeenCalled()
    expect(closeSession).not.toHaveBeenCalled()
  })
})
