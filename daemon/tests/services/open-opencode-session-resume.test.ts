/**
 * openOpenCodeSession resume/new 决策 — 集成测试
 *
 * 验证 canResume 信号到 extSessionId 决策和持久化的完整链路：
 *  - canResume=true → extSessionId 复用旧 ID，不持久化
 *  - canResume=false → 不传 extSessionId，新建后持久化新 ID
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
    runtime_type: 'opencode',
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
      ANTHROPIC_AUTH_TOKEN: 'sk-test',
      ANTHROPIC_MODEL: 'claude-test',
      OPENCODE_PROVIDER_ID: 'p1',
      OPENCODE_AGENT: 'test',
    },
  })),
}))

// mock @opencode-ai/sdk
vi.mock('@opencode-ai/sdk', () => ({
  createOpencodeClient: vi.fn(() => ({
    session: {
      create: vi.fn().mockResolvedValue({ data: { id: 'ses_new_123' } }),
      get: vi.fn(),
    },
    event: {
      subscribe: vi.fn(() => ({
        stream: (async function* () {
          yield { type: 'session.idle', properties: { sessionID: 'ses_new_123' } }
        })(),
      })),
    },
  })),
}))

// mock opencode-server
vi.mock('../../src/services/opencode-server.js', () => ({
  getOpencodeServerUrl: vi.fn().mockResolvedValue('http://localhost:9999'),
}))

// mock consumeEvents（返回 dummy async iterable 但不阻塞）
const mockConsumeEvents = vi.fn()
vi.mock('../../src/services/event-consumer.js', () => ({
  consumeEvents: (...args: unknown[]) => mockConsumeEvents(...args),
}))

// mock OpenCodeRuntime（带 spy on createSession）
vi.mock('../../src/runtime/opencode/OpenCodeRuntime.js', () => ({
  OpenCodeRuntime: class MockOpenCodeRuntime {
    id = 'opencode'
    name = 'OpenCode'
    async canResume(sessionId: string, _workdir: string) {
      return mockRuntimeCanResume(sessionId, _workdir)
    }
    async createSession(opts: unknown) {
      return mockRuntimeCreateSession(opts)
    }
  },
}))

// mock OpenCodeRuntimeSession
vi.mock('../../src/runtime/opencode/OpenCodeRuntimeSession.js', () => ({
  OpenCodeRuntimeSession: class MockOpenCodeRuntimeSession {},
}))

// Runtime manager
vi.mock('../../src/runtime/manager.js', () => {
  const MockOpenCodeRuntime = vi.mocked(
    // dynamic import would be circular; inline the class
    class {
      id = 'opencode'
      name = 'OpenCode'
      async canResume(sessionId: string, _workdir: string) {
        return mockRuntimeCanResume(sessionId, _workdir)
      }
      async createSession(opts: unknown) {
        return mockRuntimeCreateSession(opts)
      }
    },
  )
  const runtime = new MockOpenCodeRuntime()
  return {
    getRuntimeManager: vi.fn(() => ({
      requireSupported: vi.fn(),
      getRuntime: vi.fn(() => runtime),
      listRegistered: vi.fn(() => ['claude', 'opencode']),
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
vi.mock('../../src/handlers/task-event.js', () => ({
  handleTaskEvent: vi.fn(),
  handleTaskEventSync: vi.fn(),
  listTaskEvents: vi.fn(() => []),
}))

// broadcast
vi.mock('../../src/handlers/broadcast.js', () => ({
  broadcastSessionUpdated: vi.fn(),
  broadcastTaskEvent: vi.fn(),
}))

// ─── SUT ─────────────────────────────────────────────────────────────

import { ensureSessionOpen } from '../../src/services/session-lifecycle'
import type { SessionRegistry } from '../../src/session/registry'
import { SessionRegistry as SessionRegistryImpl } from '../../src/session/registry'

function registry(): SessionRegistry {
  return registryHolder.current as unknown as SessionRegistry
}

function makeDbSession(overrides: Record<string, unknown> = {}) {
  return {
    id: 's-opencode',
    task_id: 't1',
    agent_id: 'test-agent',
    workdir: '/tmp/w',
    runtime_type: 'opencode',
    runtime_session_id: null,
    last_consumed_event_id: 0,
    created_at: 1000,
    ended_at: null,
    ...overrides,
  } as never
}

// ─── tests ───────────────────────────────────────────────────────────

describe('openOpenCodeSession: canResume 信号驱动 extSessionId 和持久化决策', () => {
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

    // runtimeSession: 带 opencodeSessionId（模拟新建 session 返回）
    mockRuntimeCreateSession.mockResolvedValue({
      sessionId: 's-opencode',
      opencodeSessionId: 'ses_new_123',
      messages: (async function* () {
        // 不产生消息，让 runner 挂起
        await new Promise(() => {})
      })(),
      interrupt: vi.fn(),
      close: vi.fn(),
    })
  })

  it('canResume=true 且有旧 runtime_session_id → createSession 收到 extSessionId，不持久化', async () => {
    mockRuntimeCanResume.mockResolvedValue(true)
    mockGetSession.mockReturnValue(makeDbSession({ runtime_session_id: 'ses_old_456' }))

    const reg = registry()
    await ensureSessionOpen(reg, 's-opencode')

    // createSession 被调用，带 extSessionId
    expect(mockRuntimeCreateSession).toHaveBeenCalledTimes(1)
    const callOpts = mockRuntimeCreateSession.mock.calls[0][0] as Record<string, unknown>
    expect(callOpts.extSessionId).toBe('ses_old_456')

    // updateRuntimeSessionId 未被调用（复用旧 session，不需要持久化）
    expect(mockUpdateRuntimeSessionId).not.toHaveBeenCalled()
  })

  it('canResume=false（daemon 重启后 server 丢失 session）→ 不传 extSessionId，持久化新 ID', async () => {
    mockRuntimeCanResume.mockResolvedValue(false)
    // DB 仍有旧的 runtime_session_id（stale）
    mockGetSession.mockReturnValue(makeDbSession({ runtime_session_id: 'ses_stale_789' }))

    const reg = registry()
    await ensureSessionOpen(reg, 's-opencode')

    // createSession 被调用，extSessionId 为 undefined（走新建路径）
    expect(mockRuntimeCreateSession).toHaveBeenCalledTimes(1)
    const callOpts = mockRuntimeCreateSession.mock.calls[0][0] as Record<string, unknown>
    expect(callOpts.extSessionId).toBeUndefined()

    // updateRuntimeSessionId 被调用，持久化新的 opencode session ID
    expect(mockUpdateRuntimeSessionId).toHaveBeenCalledWith(
      expect.anything(),
      's-opencode',
      'ses_new_123',
    )
  })
})
