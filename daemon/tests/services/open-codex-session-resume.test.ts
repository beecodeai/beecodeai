/**
 * openCodexSession resume/new 决策 — 集成测试
 *
 * 验证 canResume 信号到 runtimeSessionId 决策和持久化的完整链路。
 */

import { beforeEach, describe, expect, it, vi } from 'vitest'

// ─── hoisted mocks ───────────────────────────────────────────────────

const {
  mockGetSession,
  mockCloseSession,
  mockUpdateRuntimeSessionId,
  mockGetLastConsumedEventId,
  mockOpenSession,
  mockUpdateConsumedEventId,
} = vi.hoisted(() => ({
  mockGetSession: vi.fn(),
  mockCloseSession: vi.fn(),
  mockUpdateRuntimeSessionId: vi.fn(),
  mockGetLastConsumedEventId: vi.fn(() => 0),
  mockOpenSession: vi.fn(),
  mockUpdateConsumedEventId: vi.fn(),
}))

const mockRuntimeCanResume = vi.fn()
const mockRuntimeCreateSession = vi.fn()

vi.mock('../../src/db/sessions.js', () => ({
  getSession: mockGetSession,
  closeSession: mockCloseSession,
  updateRuntimeSessionId: mockUpdateRuntimeSessionId,
  getLastConsumedEventId: mockGetLastConsumedEventId,
  openSession: mockOpenSession,
  updateConsumedEventId: mockUpdateConsumedEventId,
}))

vi.mock('../../src/db/database.js', () => ({ getDatabase: vi.fn(() => ({})) }))

vi.mock('../../src/db/agents.js', () => ({
  getAgent: vi.fn(() => ({
    id: 'test-agent',
    display_name: 'Test Agent',
    description: 'Test',
    provider_id: 'p1',
    runtime_type: 'codex',
  })),
}))

vi.mock('../../src/db/tasks.js', () => ({
  getTask: vi.fn(() => ({
    id: 't1',
    title: 'Test Task',
    repo_id: 'r1',
    agent_ids: ['test-agent'],
  })),
}))

vi.mock('../../src/db/repos.js', () => ({
  getRepo: vi.fn(() => ({
    id: 'r1',
    repo_type: 'git',
    git_url: 'https://example.com/repo.git',
    branch: 'main',
    description: null,
    subdirectory: null,
    local_path: null,
  })),
}))

vi.mock('../../src/db/model-providers.js', () => ({
  getModelProvider: vi.fn(() => ({
    id: 'p1',
    env: {
      OPENAI_API_KEY: 'sk-test',
      OPENAI_MODEL: 'gpt-4',
    },
  })),
}))

// mock consumeEvents（返回 dummy async iterable 但不阻塞）
const mockConsumeEvents = vi.fn()
vi.mock('../../src/services/event-consumer.js', () => ({
  consumeEvents: (...args: unknown[]) => mockConsumeEvents(...args),
}))

// mock CodexRuntime（带 spy on createSession）
vi.mock('../../src/runtime/codex/CodexRuntime.js', () => ({
  CodexRuntime: class MockCodexRuntime {
    id = 'codex'
    name = 'Codex'
    async canResume(sessionId: string, _workdir: string) {
      return mockRuntimeCanResume(sessionId, _workdir)
    }
    async createSession(opts: unknown) {
      return mockRuntimeCreateSession(opts)
    }
  },
}))

// mock CodexRuntimeSession
vi.mock('../../src/runtime/codex/CodexRuntimeSession.js', () => ({
  CodexRuntimeSession: class MockCodexRuntimeSession {},
}))

// Runtime manager — 返回带可控 canResume 的 CodexRuntime
const MockCodexRuntimeForManager = vi.hoisted(
  () =>
    class {
      id = 'codex'
      name = 'Codex'
      async canResume(sessionId: string, _workdir: string) {
        return mockRuntimeCanResume(sessionId, _workdir)
      }
      async createSession(opts: unknown) {
        return mockRuntimeCreateSession(opts)
      }
    },
)

vi.mock('../../src/runtime/manager.js', () => {
  const runtime = new MockCodexRuntimeForManager()
  return {
    getRuntimeManager: vi.fn(() => ({
      requireSupported: vi.fn(),
      getRuntime: vi.fn(() => runtime),
      listRegistered: vi.fn(() => ['claude', 'codex', 'opencode']),
      listSupported: vi.fn(() => ['claude', 'codex', 'opencode']),
    })),
    isOpencodeFamily: vi.fn((type: string) => type === 'opencode' || type === 'mimocode'),
    runtimeToServeCommand: vi.fn((type: string) => (type === 'mimocode' ? 'mimo' : type)),
  }
})

// registry
const registryHolder = vi.hoisted(() => ({ current: null as never }))
vi.mock('../../src/session/registry-instance.js', () => ({
  getRegistry: () => registryHolder.current,
}))

// task events
vi.mock('../../src/handlers/task-event-query.js', () => ({
  listTaskEvents: vi.fn(() => []),
}))
vi.mock('../../src/handlers/task-event.js', () => ({
  handleTaskEvent: vi.fn(),
  handleTaskEventSync: vi.fn(),
}))

// broadcast
vi.mock('../../src/handlers/broadcast.js', () => ({
  broadcastSessionUpdated: vi.fn(),
  broadcastTaskEvent: vi.fn(),
}))

// ─── SUT ─────────────────────────────────────────────────────────────

import { openSessionRuntime } from '../../src/services/session-lifecycle'
import type { SessionRegistry } from '../../src/session/registry'
import { SessionRegistry as SessionRegistryImpl } from '../../src/session/registry'

function registry(): SessionRegistry {
  return registryHolder.current as unknown as SessionRegistry
}

function makeDbSession(overrides: Record<string, unknown> = {}) {
  return {
    id: 's-codex',
    task_id: 't1',
    agent_id: 'test-agent',
    workdir: '/tmp/w',
    runtime_type: 'codex',
    runtime_session_id: null,
    last_consumed_event_id: 0,
    created_at: 1000,
    ended_at: null,
    ...overrides,
  } as never
}

// ─── tests ───────────────────────────────────────────────────────────

describe('openCodexSession: canResume 信号驱动 runtimeSessionId 和持久化决策', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    registryHolder.current = new SessionRegistryImpl({ idleTimeoutMs: 0 }) as never

    // consumeEvents: yield 一条消息让 messages() 跑一轮后停在第二轮
    mockConsumeEvents.mockReturnValue(
      (async function* () {
        yield { type: 'user', message: { role: 'user', content: 'hi' } } as never
        // 不 yield 第二条，让 for-await 阻塞（测试不等待 turn 完成）
      })(),
    )

    // runtimeSession: 带 threadId（模拟新建 session 返回）
    mockRuntimeCreateSession.mockResolvedValue({
      sessionId: 's-codex',
      runtimeSessionId: 'thread_new_123',
      messages: (async function* () {
        // 不产生消息，让 runner 挂起
        await new Promise(() => {})
      })(),
      interrupt: vi.fn(),
      close: vi.fn(),
    })
  })

  it('canResume=true 且有旧 runtime_session_id → createSession 收到并重新持久化该 ID', async () => {
    mockRuntimeCanResume.mockResolvedValue(true)
    mockGetSession.mockReturnValue(makeDbSession({ runtime_session_id: 'thread_old_456' }))

    const reg = registry()
    await openSessionRuntime(reg, 's-codex')

    // createSession 被调用，带 runtimeSessionId
    expect(mockRuntimeCreateSession).toHaveBeenCalledTimes(1)
    const callOpts = mockRuntimeCreateSession.mock.calls[0][0] as Record<string, unknown>
    expect(callOpts.runtimeSessionId).toBe('thread_old_456')

    expect(mockUpdateRuntimeSessionId).toHaveBeenCalledWith(
      expect.anything(),
      's-codex',
      'thread_new_123',
    )
  })

  it('canResume=false（daemon 重启后 thread 已丢）→ 不传 runtimeSessionId，持久化新 threadId', async () => {
    mockRuntimeCanResume.mockResolvedValue(false)
    // DB 仍有旧的 runtime_session_id（stale）
    mockGetSession.mockReturnValue(makeDbSession({ runtime_session_id: 'thread_stale_789' }))

    const reg = registry()
    await openSessionRuntime(reg, 's-codex')

    // createSession 被调用，runtimeSessionId 为 undefined（走新建路径）
    expect(mockRuntimeCreateSession).toHaveBeenCalledTimes(1)
    const callOpts = mockRuntimeCreateSession.mock.calls[0][0] as Record<string, unknown>
    expect(callOpts.runtimeSessionId).toBeUndefined()

    // updateRuntimeSessionId 被调用，持久化新的 Codex thread ID
    expect(mockUpdateRuntimeSessionId).toHaveBeenCalledWith(
      expect.anything(),
      's-codex',
      'thread_new_123',
    )
  })

  it('passes the agent model provider ID to the Codex runtime', async () => {
    mockRuntimeCanResume.mockResolvedValue(false)
    mockGetSession.mockReturnValue(makeDbSession())

    await openSessionRuntime(registry(), 's-codex')

    const callOpts = mockRuntimeCreateSession.mock.calls[0][0] as Record<string, unknown>
    expect(callOpts.modelProviderId).toBe('p1')
  })
})
