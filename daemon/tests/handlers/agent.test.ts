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
import { closeTask, createTask } from '../../src/db/tasks'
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
import {
  registerTaskEventListener,
  unregisterTaskEventListener,
} from '../../src/handlers/ws-stream'
import type { HandlerCtx } from '../../src/rpc'
import { runMessageDeliveryScript } from '../../src/services/external-agent-delivery'
import { sessionFailedEmitter } from '../../src/services/session-failure'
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

function makeProjectionCtx() {
  const listeners = new Set<(event: unknown) => void>()
  const registry = {
    get: vi.fn(),
    close: vi.fn().mockResolvedValue(undefined),
    subscribeProjectedLifecycle: vi.fn((listener: (event: unknown) => void) => {
      listeners.add(listener)
      return () => listeners.delete(listener)
    }),
  } as unknown as SessionRegistry
  return {
    ctx: makeCtx({ registry }),
    registry,
    emit(event: unknown) {
      for (const listener of listeners) listener(event)
    },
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
  function makeTask(overrides: Record<string, unknown> = {}) {
    return {
      id: 't1',
      num: 1,
      repo_id: '__system_test__',
      title: '[自检] Test',
      status: 'open',
      agent_ids: [],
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
      paused_agent_ids: [],
      ...overrides,
    }
  }

  function makeSession(overrides: Record<string, unknown> = {}) {
    return {
      id: 's1',
      task_id: 't1',
      agent_id: 'a1',
      workdir: '/tmp/test',
      runtime_type: 'claude',
      runtime_session_id: null,
      last_consumed_event_id: 0,
      created_at: 0,
      ended_at: null,
      ...overrides,
    }
  }

  beforeEach(() => {
    vi.clearAllMocks()
    ensureAgentSessionReady.mockResolvedValue(undefined)
    // 清理 emitter 监听器，防止测试间泄漏
    sessionFailedEmitter.removeAllListeners()

    // 默认：Agent 存在，有 provider
    vi.mocked(getAgent).mockReturnValue(
      makeAgent({ id: 'a1', provider_id: 'p1', runtime_type: 'claude' }),
    )

    // 默认：test repo 不存在（首次创建）
    vi.mocked(getRepo).mockReturnValue(undefined)
    vi.mocked(createRepo).mockReturnValue({
      id: '__system_test__',
      repo_type: 'test',
      git_url: null,
      branch: 'main',
      description: '系统自检代码库',
      subdirectory: null,
      local_path: null,
      allow_init_script: false,
      created_at: 0,
      updated_at: 0,
    })

    // 默认：任务创建成功
    vi.mocked(createTask).mockReturnValue(makeTask())

    // 默认：comment 创建成功
    vi.mocked(handleCommentCreate).mockResolvedValue({
      id: 1,
      repo_id: '__system_test__',
      task_id: 't1',
      author_id: null,
      author_type: 'human',
      content: 'test',
      created_at: 0,
    })

    // 默认：session 查询返回空（防止 buffer 监听干扰）
    vi.mocked(listSessions).mockReturnValue([])
    vi.mocked(closeSession).mockReturnValue(undefined as never)
    vi.mocked(closeTask).mockReturnValue(undefined as never)
  })

  describe('validation', () => {
    it('agent not found → AgentNotFound', async () => {
      vi.mocked(getAgent).mockReturnValue(undefined)
      await expect(handleAgentSelfTest(makeCtx(), { agent_id: 'x' })).rejects.toMatchObject({
        code: 'AgentNotFound',
      })
    })

    it('agent without provider → InvalidParams', async () => {
      vi.mocked(getAgent).mockReturnValue(makeAgent({ id: 'a1', provider_id: '' }))
      await expect(handleAgentSelfTest(makeCtx(), { agent_id: 'a1' })).rejects.toMatchObject({
        code: 'InvalidParams',
      })
    })

    it('missing agent_id → InvalidParams', async () => {
      await expect(handleAgentSelfTest(makeCtx(), {})).rejects.toMatchObject({
        code: 'InvalidParams',
      })
    })
  })

  describe('comment creation failure', () => {
    it('returns ok=false when handleCommentCreate throws', async () => {
      vi.mocked(handleCommentCreate).mockRejectedValue(new Error('Provider not found'))
      const result = await handleAgentSelfTest(makeCtx(), { agent_id: 'a1' })
      expect(result).toMatchObject({ ok: false })
      expect(result.error).toContain('自检启动失败')
      expect(closeTask).toHaveBeenCalled()
    })
  })

  describe('success path', () => {
    it('does not succeed when the target comment arrives before clean turn completion', async () => {
      let taskListener: ((event: unknown) => void) | undefined
      const projection = makeProjectionCtx()
      vi.mocked(listSessions).mockReturnValue([makeSession()])
      vi.mocked(registerTaskEventListener).mockImplementation((_taskId, listener) => {
        taskListener = listener as (event: unknown) => void
      })

      const resultPromise = handleAgentSelfTest(projection.ctx, { agent_id: 'a1' })
      await vi.waitFor(() => expect(taskListener).toBeDefined())
      taskListener?.({
        id: 2,
        type: 'comment',
        author_type: 'agent',
        author_id: 'a1',
        task_id: 't1',
        content: '收到',
        created_at: Date.now(),
      })

      let settled = false
      void resultPromise.then(() => {
        settled = true
      })
      await Promise.resolve()
      expect(settled).toBe(false)

      projection.emit({
        type: 'result',
        sessionId: 's1',
        taskId: 't1',
        agentId: 'a1',
        seq: 4,
        data: { type: 'result', subtype: 'success', is_error: false, result: 'done' },
      })
      projection.emit({
        type: 'turn-ended',
        sessionId: 's1',
        taskId: 't1',
        agentId: 'a1',
        seq: 5,
        fact: { type: 'turn-ended', outcome: 'completed' },
      })

      await expect(resultPromise).resolves.toMatchObject({
        ok: true,
        agent_comment: '收到',
        comment_received: true,
        clean_completion: true,
        turn_terminal_seq: 5,
      })
    })

    it('joins a clean terminal that arrives before the target comment', async () => {
      let taskListener: ((event: unknown) => void) | undefined
      const projection = makeProjectionCtx()
      vi.mocked(listSessions).mockReturnValue([makeSession()])
      vi.mocked(registerTaskEventListener).mockImplementation((_taskId, listener) => {
        taskListener = listener as (event: unknown) => void
      })

      const resultPromise = handleAgentSelfTest(projection.ctx, { agent_id: 'a1' })
      await vi.waitFor(() =>
        expect(
          (
            projection.registry as unknown as {
              subscribeProjectedLifecycle: ReturnType<typeof vi.fn>
            }
          ).subscribeProjectedLifecycle,
        ).toHaveBeenCalledOnce(),
      )
      projection.emit({
        type: 'result',
        sessionId: 's1',
        taskId: 't1',
        agentId: 'a1',
        seq: 4,
        data: { type: 'result', subtype: 'success', is_error: false, result: 'done' },
      })
      projection.emit({
        type: 'turn-ended',
        sessionId: 's1',
        taskId: 't1',
        agentId: 'a1',
        seq: 5,
        fact: { type: 'turn-ended', outcome: 'completed' },
      })
      await Promise.resolve()
      taskListener?.({
        id: 2,
        type: 'comment',
        author_type: 'agent',
        author_id: 'a1',
        task_id: 't1',
        content: '收到',
        created_at: Date.now(),
      })

      await expect(resultPromise).resolves.toMatchObject({ ok: true, clean_completion: true })
    })

    it('waits for the target agent session before looking it up', async () => {
      let capturedListener: ((event: unknown) => void) | undefined
      const projection = makeProjectionCtx()
      let releaseSessionReady!: () => void
      ensureAgentSessionReady.mockReturnValueOnce(
        new Promise<void>((resolve) => {
          releaseSessionReady = resolve
        }),
      )
      vi.mocked(registerTaskEventListener).mockImplementation((_taskId, listener) => {
        capturedListener = listener as (event: unknown) => void
      })

      const resultPromise = handleAgentSelfTest(projection.ctx, { agent_id: 'a1' })
      await vi.waitFor(() => expect(ensureAgentSessionReady).toHaveBeenCalledWith('t1', 'a1'))
      expect(listSessions).not.toHaveBeenCalled()

      releaseSessionReady()
      setTimeout(() => {
        capturedListener?.({
          id: 2,
          type: 'comment',
          author_type: 'agent',
          author_id: 'a1',
          task_id: 't1',
          content: '收到',
          created_at: Date.now(),
        })
        projection.emit({
          type: 'result',
          sessionId: 's1',
          taskId: 't1',
          agentId: 'a1',
          seq: 4,
          data: { type: 'result', subtype: 'success', is_error: false },
        })
        projection.emit({
          type: 'turn-ended',
          sessionId: 's1',
          taskId: 't1',
          agentId: 'a1',
          seq: 5,
          fact: { type: 'turn-ended', outcome: 'completed' },
        })
      }, 0)

      await expect(resultPromise).resolves.toMatchObject({ ok: true, agent_comment: '收到' })
      expect(listSessions).toHaveBeenCalledWith(expect.anything(), {
        taskId: 't1',
        agentId: 'a1',
      })
    })

    it('agent comment → ok=true', async () => {
      // 捕获 task listener
      let capturedListener: ((event: unknown) => void) | undefined
      const projection = makeProjectionCtx()
      vi.mocked(registerTaskEventListener).mockImplementation((_taskId, listener) => {
        capturedListener = listener as (event: unknown) => void
      })

      // 触发 handleCommentCreate 后，模拟 agent 回复
      vi.mocked(handleCommentCreate).mockImplementation(async () => {
        // 异步触发 agent comment
        setTimeout(() => {
          capturedListener?.({
            id: 2,
            type: 'comment',
            author_type: 'agent',
            author_id: 'a1',
            task_id: 't1',
            content: '收到',
            created_at: Date.now(),
          })
          projection.emit({
            type: 'result',
            sessionId: 's1',
            taskId: 't1',
            agentId: 'a1',
            seq: 4,
            data: { type: 'result', subtype: 'success', is_error: false },
          })
          projection.emit({
            type: 'turn-ended',
            sessionId: 's1',
            taskId: 't1',
            agentId: 'a1',
            seq: 5,
            fact: { type: 'turn-ended', outcome: 'completed' },
          })
        }, 0)
        return {
          id: 1,
          repo_id: '__system_test__',
          task_id: 't1',
          author_id: null,
          author_type: 'human',
          content: 'test',
          created_at: 0,
        }
      })

      const result = await handleAgentSelfTest(projection.ctx, { agent_id: 'a1' })
      expect(result).toMatchObject({ ok: true, agent_comment: '收到' })
      expect(result.duration_ms).toBeGreaterThanOrEqual(0)
      expect(result.task_id).toBe('t1')
    })

    it('waits for registry close so the terminal message is durable before returning', async () => {
      let capturedListener: ((event: unknown) => void) | undefined
      const projection = makeProjectionCtx()
      let releaseClose!: () => void
      const closeCompleted = new Promise<void>((resolve) => {
        releaseClose = resolve
      })
      const close = vi.fn(() => closeCompleted)
      ;(projection.registry as unknown as { close: ReturnType<typeof vi.fn> }).close = close
      vi.mocked(listSessions).mockReturnValue([makeSession()])
      vi.mocked(registerTaskEventListener).mockImplementation((_taskId, listener) => {
        capturedListener = listener as (event: unknown) => void
      })
      vi.mocked(handleCommentCreate).mockImplementation(async () => {
        setTimeout(() => {
          capturedListener?.({
            id: 2,
            type: 'comment',
            author_type: 'agent',
            author_id: 'a1',
            task_id: 't1',
            content: '收到',
            created_at: Date.now(),
          })
          projection.emit({
            type: 'result',
            sessionId: 's1',
            taskId: 't1',
            agentId: 'a1',
            seq: 4,
            data: { type: 'result', subtype: 'success', is_error: false },
          })
          projection.emit({
            type: 'turn-ended',
            sessionId: 's1',
            taskId: 't1',
            agentId: 'a1',
            seq: 5,
            fact: { type: 'turn-ended', outcome: 'completed' },
          })
        }, 0)
        return {
          id: 1,
          repo_id: '__system_test__',
          task_id: 't1',
          author_id: null,
          author_type: 'human',
          content: 'test',
          created_at: 0,
        }
      })

      const resultPromise = handleAgentSelfTest(projection.ctx, { agent_id: 'a1' })
      await vi.waitFor(() => expect(close).toHaveBeenCalledWith('s1'))
      let settled = false
      void resultPromise.then(() => {
        settled = true
      })
      await Promise.resolve()
      expect(settled).toBe(false)

      releaseClose()
      await expect(resultPromise).resolves.toMatchObject({ ok: true })
    })
  })

  describe('emitter failure path', () => {
    it('sessionFailedEmitter → ok=false', async () => {
      vi.mocked(registerTaskEventListener).mockImplementation(() => {})

      vi.mocked(handleCommentCreate).mockImplementation(async () => {
        // 模拟 markSessionFailed 触发 emitter
        setTimeout(() => {
          sessionFailedEmitter.emit('failed', {
            sessionId: 's1',
            taskId: 't1',
            errorMessage: 'API key invalid',
          })
        }, 0)
        return {
          id: 1,
          repo_id: '__system_test__',
          task_id: 't1',
          author_id: null,
          author_type: 'human',
          content: 'test',
          created_at: 0,
        }
      })

      const result = await handleAgentSelfTest(makeCtx(), { agent_id: 'a1' })
      expect(result).toMatchObject({ ok: false })
      expect(result.error).toContain('API key invalid')
    })

    it('emitter for different taskId → ignored (agent comment wins)', async () => {
      let capturedListener: ((event: unknown) => void) | undefined
      const projection = makeProjectionCtx()
      vi.mocked(registerTaskEventListener).mockImplementation((_taskId, listener) => {
        capturedListener = listener as (event: unknown) => void
      })

      vi.mocked(handleCommentCreate).mockImplementation(async () => {
        // 不同 taskId 的 emitter 事件 → 应被忽略
        setTimeout(() => {
          sessionFailedEmitter.emit('failed', {
            sessionId: 's2',
            taskId: 'other-task',
            errorMessage: 'should be ignored',
          })
        }, 0)
        // agent 正常回复
        setTimeout(() => {
          capturedListener?.({
            id: 2,
            type: 'comment',
            author_type: 'agent',
            author_id: 'a1',
            task_id: 't1',
            content: '收到',
            created_at: Date.now(),
          })
          projection.emit({
            type: 'result',
            sessionId: 's1',
            taskId: 't1',
            agentId: 'a1',
            seq: 4,
            data: { type: 'result', subtype: 'success', is_error: false },
          })
          projection.emit({
            type: 'turn-ended',
            sessionId: 's1',
            taskId: 't1',
            agentId: 'a1',
            seq: 5,
            fact: { type: 'turn-ended', outcome: 'completed' },
          })
        }, 0)
        return {
          id: 1,
          repo_id: '__system_test__',
          task_id: 't1',
          author_id: null,
          author_type: 'human',
          content: 'test',
          created_at: 0,
        }
      })

      const result = await handleAgentSelfTest(projection.ctx, { agent_id: 'a1' })
      expect(result).toMatchObject({ ok: true, agent_comment: '收到' })
    })

    it('non-fatal system comment (⚠️ warning) → ignored, agent reply wins', async () => {
      let capturedListener: ((event: unknown) => void) | undefined
      const projection = makeProjectionCtx()
      vi.mocked(registerTaskEventListener).mockImplementation((_taskId, listener) => {
        capturedListener = listener as (event: unknown) => void
      })

      vi.mocked(handleCommentCreate).mockImplementation(async () => {
        // 非致命警告（writeSystemComment）— 不应导致失败
        setTimeout(() => {
          capturedListener?.({
            id: 3,
            type: 'comment',
            author_type: 'system',
            author_id: null,
            task_id: 't1',
            content: '⚠️ Agent 准备过程中遇到问题：子目录不存在，已回退。Agent 已启动。',
            created_at: Date.now(),
          })
          projection.emit({
            type: 'result',
            sessionId: 's1',
            taskId: 't1',
            agentId: 'a1',
            seq: 4,
            data: { type: 'result', subtype: 'success', is_error: false },
          })
          projection.emit({
            type: 'turn-ended',
            sessionId: 's1',
            taskId: 't1',
            agentId: 'a1',
            seq: 5,
            fact: { type: 'turn-ended', outcome: 'completed' },
          })
        }, 0)
        // agent 正常回复
        setTimeout(() => {
          capturedListener?.({
            id: 4,
            type: 'comment',
            author_type: 'agent',
            author_id: 'a1',
            task_id: 't1',
            content: '收到',
            created_at: Date.now(),
          })
        }, 0)
        return {
          id: 1,
          repo_id: '__system_test__',
          task_id: 't1',
          author_id: null,
          author_type: 'human',
          content: 'test',
          created_at: 0,
        }
      })

      const result = await handleAgentSelfTest(projection.ctx, { agent_id: 'a1' })
      expect(result).toMatchObject({ ok: true, agent_comment: '收到' })
    })
  })

  describe('projected turn completion failures', () => {
    it('fails with the Runtime error details even after the target comment arrived', async () => {
      let taskListener: ((event: unknown) => void) | undefined
      const projection = makeProjectionCtx()
      vi.mocked(listSessions).mockReturnValue([makeSession()])
      vi.mocked(registerTaskEventListener).mockImplementation((_taskId, listener) => {
        taskListener = listener as (event: unknown) => void
      })

      const resultPromise = handleAgentSelfTest(projection.ctx, { agent_id: 'a1' })
      await vi.waitFor(() => expect(taskListener).toBeDefined())
      taskListener?.({
        type: 'comment',
        author_type: 'agent',
        author_id: 'a1',
        task_id: 't1',
        content: '收到',
      })
      projection.emit({
        type: 'result',
        sessionId: 's1',
        taskId: 't1',
        agentId: 'a1',
        seq: 4,
        data: {
          type: 'result',
          subtype: 'error_during_execution',
          is_error: true,
          errors: ['API rate limit exceeded'],
        },
      })

      await expect(resultPromise).resolves.toMatchObject({
        ok: false,
        failure_reason: 'turn_error',
        error: 'API rate limit exceeded',
        comment_received: true,
        clean_completion: false,
        turn_result: 'error',
      })
    })

    it('fails when the Session dies after the target comment', async () => {
      let taskListener: ((event: unknown) => void) | undefined
      const projection = makeProjectionCtx()
      vi.mocked(listSessions).mockReturnValue([makeSession()])
      vi.mocked(registerTaskEventListener).mockImplementation((_taskId, listener) => {
        taskListener = listener as (event: unknown) => void
      })

      const resultPromise = handleAgentSelfTest(projection.ctx, { agent_id: 'a1' })
      await vi.waitFor(() => expect(taskListener).toBeDefined())
      taskListener?.({
        type: 'comment',
        author_type: 'agent',
        author_id: 'a1',
        task_id: 't1',
        content: '收到',
      })
      projection.emit({
        type: 'session-terminal',
        sessionId: 's1',
        taskId: 't1',
        agentId: 'a1',
        seq: 4,
        fact: {
          type: 'session-terminal',
          reason: 'dead',
          code: 'RUNTIME_WORKER_EXITED',
          message: 'worker exited code=9',
        },
      })

      await expect(resultPromise).resolves.toMatchObject({
        ok: false,
        failure_reason: 'session_dead',
        error: 'worker exited code=9',
      })
    })

    it.each([
      'aborted_streaming',
      'aborted_tools',
    ])('rejects %s even if turn-ended says completed', async (terminalReason) => {
      let taskListener: ((event: unknown) => void) | undefined
      const projection = makeProjectionCtx()
      vi.mocked(listSessions).mockReturnValue([makeSession()])
      vi.mocked(registerTaskEventListener).mockImplementation((_taskId, listener) => {
        taskListener = listener as (event: unknown) => void
      })

      const resultPromise = handleAgentSelfTest(projection.ctx, { agent_id: 'a1' })
      await vi.waitFor(() => expect(taskListener).toBeDefined())
      taskListener?.({
        type: 'comment',
        author_type: 'agent',
        author_id: 'a1',
        task_id: 't1',
        content: '收到',
      })
      projection.emit({
        type: 'result',
        sessionId: 's1',
        taskId: 't1',
        agentId: 'a1',
        seq: 4,
        data: {
          type: 'result',
          subtype: 'success',
          is_error: false,
          terminal_reason: terminalReason,
        },
      })
      projection.emit({
        type: 'turn-ended',
        sessionId: 's1',
        taskId: 't1',
        agentId: 'a1',
        seq: 5,
        fact: { type: 'turn-ended', outcome: 'completed' },
      })

      await expect(resultPromise).resolves.toMatchObject({
        ok: false,
        failure_reason: 'turn_aborted',
        turn_result: 'aborted',
        clean_completion: false,
      })
    })

    it('fails when the committed turn terminal reports turn-error', async () => {
      let taskListener: ((event: unknown) => void) | undefined
      const projection = makeProjectionCtx()
      vi.mocked(listSessions).mockReturnValue([makeSession()])
      vi.mocked(registerTaskEventListener).mockImplementation((_taskId, listener) => {
        taskListener = listener as (event: unknown) => void
      })

      const resultPromise = handleAgentSelfTest(projection.ctx, { agent_id: 'a1' })
      await vi.waitFor(() => expect(taskListener).toBeDefined())
      taskListener?.({
        type: 'comment',
        author_type: 'agent',
        author_id: 'a1',
        task_id: 't1',
        content: '收到',
      })
      projection.emit({
        type: 'turn-ended',
        sessionId: 's1',
        taskId: 't1',
        agentId: 'a1',
        seq: 5,
        fact: { type: 'turn-ended', outcome: 'turn-error', errorMessage: 'tool failed' },
      })

      await expect(resultPromise).resolves.toMatchObject({
        ok: false,
        failure_reason: 'turn_error',
        error: 'tool failed',
        comment_received: true,
        clean_completion: false,
      })
    })
  })

  describe('completion timeout evidence', () => {
    it('times out with a comment but no clean terminal', async () => {
      vi.useFakeTimers()
      try {
        let taskListener: ((event: unknown) => void) | undefined
        const projection = makeProjectionCtx()
        vi.mocked(listSessions).mockReturnValue([makeSession()])
        vi.mocked(registerTaskEventListener).mockImplementation((_taskId, listener) => {
          taskListener = listener as (event: unknown) => void
        })

        const resultPromise = handleAgentSelfTest(projection.ctx, { agent_id: 'a1' })
        await vi.advanceTimersByTimeAsync(0)
        taskListener?.({
          type: 'comment',
          author_type: 'agent',
          author_id: 'a1',
          task_id: 't1',
          content: '收到',
        })
        await vi.advanceTimersByTimeAsync(45_000)

        await expect(resultPromise).resolves.toMatchObject({
          ok: false,
          failure_reason: 'timeout_missing_clean_completion',
          comment_received: true,
          clean_completion: false,
        })
      } finally {
        vi.useRealTimers()
      }
    })

    it('times out with a clean terminal but no target comment', async () => {
      vi.useFakeTimers()
      try {
        const projection = makeProjectionCtx()
        vi.mocked(listSessions).mockReturnValue([makeSession()])
        const resultPromise = handleAgentSelfTest(projection.ctx, { agent_id: 'a1' })
        await vi.advanceTimersByTimeAsync(0)
        projection.emit({
          type: 'result',
          sessionId: 's1',
          taskId: 't1',
          agentId: 'a1',
          seq: 4,
          data: { type: 'result', subtype: 'success', is_error: false },
        })
        projection.emit({
          type: 'turn-ended',
          sessionId: 's1',
          taskId: 't1',
          agentId: 'a1',
          seq: 5,
          fact: { type: 'turn-ended', outcome: 'completed' },
        })
        await vi.advanceTimersByTimeAsync(45_000)

        await expect(resultPromise).resolves.toMatchObject({
          ok: false,
          failure_reason: 'timeout_missing_comment',
          comment_received: false,
          clean_completion: true,
          turn_terminal_seq: 5,
        })
      } finally {
        vi.useRealTimers()
      }
    })
  })

  describe('listener and cleanup robustness', () => {
    it('returns a structured failure when projection listener registration throws', async () => {
      const ctx = makeCtx({
        registry: {
          get: vi.fn(),
          close: vi.fn(),
          subscribeProjectedLifecycle: vi.fn(() => {
            throw new Error('listener unavailable')
          }),
        } as unknown as SessionRegistry,
      })

      const result = await handleAgentSelfTest(ctx, { agent_id: 'a1' })

      expect(result).toMatchObject({
        ok: false,
        failure_reason: 'listener_registration_failed',
        error: expect.stringContaining('listener unavailable'),
      })
      expect(handleCommentCreate).not.toHaveBeenCalled()
      expect(unregisterTaskEventListener).toHaveBeenCalledOnce()

      vi.mocked(handleCommentCreate).mockRejectedValueOnce(new Error('second run reached startup'))
      await expect(handleAgentSelfTest(makeCtx(), { agent_id: 'a1' })).resolves.toMatchObject({
        failure_reason: 'startup_failed',
        error: expect.stringContaining('second run reached startup'),
      })
    })

    it('settles once when comments and terminals are duplicated or arrive late', async () => {
      let taskListener: ((event: unknown) => void) | undefined
      const projection = makeProjectionCtx()
      vi.mocked(listSessions).mockReturnValue([makeSession()])
      vi.mocked(registerTaskEventListener).mockImplementation((_taskId, listener) => {
        taskListener = listener as (event: unknown) => void
      })

      const resultPromise = handleAgentSelfTest(projection.ctx, { agent_id: 'a1' })
      await vi.waitFor(() => expect(taskListener).toBeDefined())
      const comment = {
        type: 'comment',
        author_type: 'agent',
        author_id: 'a1',
        task_id: 't1',
        content: '收到',
      }
      const result = {
        type: 'result',
        sessionId: 's1',
        taskId: 't1',
        agentId: 'a1',
        seq: 4,
        data: { type: 'result', subtype: 'success', is_error: false },
      }
      const terminal = {
        type: 'turn-ended',
        sessionId: 's1',
        taskId: 't1',
        agentId: 'a1',
        seq: 5,
        fact: { type: 'turn-ended', outcome: 'completed' },
      }
      taskListener?.(comment)
      taskListener?.(comment)
      projection.emit(result)
      projection.emit(result)
      projection.emit(terminal)
      projection.emit(terminal)
      projection.emit({
        type: 'session-terminal',
        sessionId: 's1',
        taskId: 't1',
        agentId: 'a1',
        seq: 6,
        fact: { type: 'session-terminal', reason: 'dead', message: 'late failure' },
      })

      await expect(resultPromise).resolves.toMatchObject({ ok: true, turn_terminal_seq: 5 })
    })

    it('preserves the settled failure and releases the lock when Session close rejects', async () => {
      const projection = makeProjectionCtx()
      ;(
        projection.registry as unknown as { close: ReturnType<typeof vi.fn> }
      ).close.mockRejectedValue(new Error('close failed'))
      vi.mocked(listSessions).mockReturnValue([makeSession()])
      const firstPromise = handleAgentSelfTest(projection.ctx, { agent_id: 'a1' })
      await vi.waitFor(() =>
        expect(
          (
            projection.registry as unknown as {
              subscribeProjectedLifecycle: ReturnType<typeof vi.fn>
            }
          ).subscribeProjectedLifecycle,
        ).toHaveBeenCalledOnce(),
      )
      projection.emit({
        type: 'result',
        sessionId: 's1',
        taskId: 't1',
        agentId: 'a1',
        seq: 4,
        data: {
          type: 'result',
          subtype: 'error_during_execution',
          is_error: true,
          errors: ['provider failed'],
        },
      })

      await expect(firstPromise).resolves.toMatchObject({
        ok: false,
        failure_reason: 'turn_error',
        error: 'provider failed',
      })

      vi.mocked(handleCommentCreate).mockRejectedValueOnce(new Error('second run reached startup'))
      vi.mocked(listSessions).mockReturnValue([])
      await expect(handleAgentSelfTest(makeCtx(), { agent_id: 'a1' })).resolves.toMatchObject({
        ok: false,
        error: expect.stringContaining('second run reached startup'),
      })
    })
  })

  describe('test repo lifecycle', () => {
    it('creates test repo on first call when not exists', async () => {
      vi.mocked(getRepo).mockReturnValue(undefined)
      vi.mocked(registerTaskEventListener).mockImplementation(() => {})

      // abort early via comment failure to simplify
      vi.mocked(handleCommentCreate).mockRejectedValue(new Error('early abort'))

      await handleAgentSelfTest(makeCtx(), { agent_id: 'a1' })
      expect(createRepo).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ id: '__system_test__', repo_type: 'test' }),
      )
    })

    it('reuses existing test repo', async () => {
      vi.mocked(getRepo).mockReturnValue({
        id: '__system_test__',
        repo_type: 'test',
        git_url: null,
        branch: 'main',
        description: null,
        subdirectory: null,
        local_path: null,
        allow_init_script: false,
        created_at: 0,
        updated_at: 0,
      })
      vi.mocked(registerTaskEventListener).mockImplementation(() => {})
      vi.mocked(handleCommentCreate).mockRejectedValue(new Error('early abort'))

      await handleAgentSelfTest(makeCtx(), { agent_id: 'a1' })
      expect(createRepo).not.toHaveBeenCalled()
    })
  })

  describe('concurrency guard', () => {
    it('blocks concurrent self-test for same agent', async () => {
      let capturedListener: ((event: unknown) => void) | undefined
      const projection = makeProjectionCtx()
      vi.mocked(registerTaskEventListener).mockImplementation((_taskId, listener) => {
        capturedListener = listener as (event: unknown) => void
      })
      vi.mocked(handleCommentCreate).mockResolvedValue({
        id: 1,
        repo_id: '__system_test__',
        task_id: 't1',
        author_id: null,
        author_type: 'human',
        content: 'test',
        created_at: 0,
      })

      // 第一次自检：不 await，让它卡在 resultPromise
      const firstPromise = handleAgentSelfTest(projection.ctx, { agent_id: 'a1' })

      // 第二次同 agent 调用：应被并发保护拦截
      await expect(handleAgentSelfTest(projection.ctx, { agent_id: 'a1' })).rejects.toMatchObject({
        code: 'InvalidParams',
        message: expect.stringContaining('正在进行自检'),
      })

      // 触发第一次的 agent comment → firstPromise resolve + finally 释放锁
      capturedListener?.({
        id: 2,
        type: 'comment',
        author_type: 'agent',
        author_id: 'a1',
        task_id: 't1',
        content: '收到',
        created_at: Date.now(),
      })
      projection.emit({
        type: 'result',
        sessionId: 's1',
        taskId: 't1',
        agentId: 'a1',
        seq: 4,
        data: { type: 'result', subtype: 'success', is_error: false },
      })
      projection.emit({
        type: 'turn-ended',
        sessionId: 's1',
        taskId: 't1',
        agentId: 'a1',
        seq: 5,
        fact: { type: 'turn-ended', outcome: 'completed' },
      })
      const firstResult = await firstPromise
      expect(firstResult.ok).toBe(true)
    })

    it('releases lock on exception', async () => {
      vi.mocked(createTask).mockImplementation(() => {
        throw new Error('db crash')
      })

      // 第一次抛异常 → finally 释放锁
      await expect(handleAgentSelfTest(makeCtx(), { agent_id: 'a1' })).rejects.toThrow('db crash')

      // 第二次不应被 '正在自检' 拦截
      vi.mocked(createTask).mockReturnValue(makeTask())
      vi.mocked(registerTaskEventListener).mockImplementation(() => {})
      vi.mocked(handleCommentCreate).mockRejectedValue(new Error('abort'))

      const result = await handleAgentSelfTest(makeCtx(), { agent_id: 'a1' })
      expect(result.ok).toBe(false)
      expect(result.error).toContain('abort')
    })

    it('releases lock even when closeTask throws', async () => {
      // closeTask 抛异常不能阻止 selfTestInFlight.delete
      vi.mocked(closeTask).mockImplementation(() => {
        throw new Error('db error on close')
      })
      vi.mocked(registerTaskEventListener).mockImplementation(() => {})
      vi.mocked(handleCommentCreate).mockRejectedValue(new Error('abort'))

      // 第一次抛异常，finally 应释放锁（即使 closeTask 也抛异常）
      await handleAgentSelfTest(makeCtx(), { agent_id: 'a1' })

      // 第二次不应被 '正在自检' 拦截
      vi.mocked(closeTask).mockImplementation(() => {})
      const result = await handleAgentSelfTest(makeCtx(), { agent_id: 'a1' })
      expect(result.ok).toBe(false)
      expect(result.error).toContain('abort')
    })
  })
})
