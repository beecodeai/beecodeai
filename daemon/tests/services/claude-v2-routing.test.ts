/**
 * Phase 1 路由测试 — session-lifecycle Claude V2 后缀灰度
 *
 * 验证：
 *  - agent.id 以 -claude-v2 结尾 → 走 V2（runtimeSession 路径）
 *  - agent.id 不以 -claude-v2 结尾 → 走 legacy（options 路径）
 */

import { beforeEach, describe, expect, it, vi } from 'vitest'
import { TurnQueue } from '../../src/session/turn-queue'

// ─── vi.hoisted：mock 函数在 vi.mock 提升前初始化 ────────────────────

const {
  mockBuildAgentSdkOptions,
  mockBuildImageReadGuardHooks,
  mockCreateSession,
  mockRegistryOpenSession,
  mockAgentIdRef,
} = vi.hoisted(() => {
  const mockBuildAgentSdkOptions = vi.fn().mockResolvedValue({ mockedOptions: true })
  const mockBuildImageReadGuardHooks = vi.fn().mockReturnValue({} as never)
  const mockCreateSession = vi.fn()
  const mockRegistryOpenSession = vi.fn()
  const mockAgentIdRef = { current: 'test-agent' }
  return {
    mockBuildAgentSdkOptions,
    mockBuildImageReadGuardHooks,
    mockCreateSession,
    mockRegistryOpenSession,
    mockAgentIdRef,
  }
})

// ─── mocks ────────────────────────────────────────────────────────────

vi.mock('../../src/services/agent-options', () => ({
  buildAgentSdkOptions: mockBuildAgentSdkOptions,
}))
vi.mock('../../src/services/image-read-guard', () => ({
  buildImageReadGuardHooks: mockBuildImageReadGuardHooks,
}))

// ClaudeRuntime 必须是可 new 的构造函数
vi.mock('../../src/runtime/claude/ClaudeRuntime', () => {
  const Fn = function (this: Record<string, unknown>) {
    this.id = 'claude'
    this.name = 'Claude Code'
    this.createSession = mockCreateSession
  } as unknown as { new (): object }
  return { ClaudeRuntime: Fn }
})

const mockDb = {} as never

vi.mock('../../src/db/agents', () => ({
  getAgent: vi.fn(() => ({
    id: mockAgentIdRef.current,
    display_name: 'Test Agent',
    description: 'test',
    runtime_type: 'claude',
    provider_id: 'provider-1',
  })),
}))

vi.mock('../../src/db/database', () => ({
  getDatabase: vi.fn(() => mockDb),
}))

vi.mock('../../src/db/model-providers', () => ({
  getModelProvider: vi.fn(() => ({
    id: 'provider-1',
    env: { ANTHROPIC_API_KEY: 'test' },
  })),
}))

vi.mock('../../src/db/repos', () => ({
  getRepo: vi.fn(() => ({
    id: 'repo-1',
    repo_type: 'github',
    git_url: 'git@github.com:test/test.git',
    branch: 'main',
    description: null,
    subdirectory: null,
    local_path: null,
  })),
}))

vi.mock('../../src/db/tasks', () => ({
  getTask: vi.fn(() => ({
    id: 'task-1',
    title: 'Test Task',
    repo_id: 'repo-1',
  })),
}))

vi.mock('../../src/db/sessions', () => ({
  getSession: vi.fn(() => ({
    id: 's1',
    task_id: 'task-1',
    agent_id: mockAgentIdRef.current,
    workdir: '/tmp/test',
    ended_at: null,
    runtime_session_id: null,
  })),
  getLastConsumedEventId: vi.fn(() => null),
  openSession: vi.fn(),
  closeSession: vi.fn(),
  updateRuntimeSessionId: vi.fn(),
}))

vi.mock('../../src/handlers/task-event', () => ({
  handleTaskEvent: vi.fn().mockResolvedValue(undefined),
  listTaskEvents: vi.fn(() => []),
}))

vi.mock('../../src/handlers/broadcast', () => ({
  broadcastSessionUpdated: vi.fn(),
}))

vi.mock('../../src/session/registry-instance', () => ({
  getRegistry: vi.fn(() => ({
    get: vi.fn().mockReturnValue(undefined),
    openSession: mockRegistryOpenSession,
    markTurnRunning: vi.fn(),
    registerPlaceholder: vi.fn(),
    attachTurnQueue: vi.fn(() => new TurnQueue()),
    close: vi.fn().mockResolvedValue(undefined),
  })),
}))

vi.mock('../../src/runtime/manager', () => ({
  getRuntimeManager: vi.fn(() => ({
    requireSupported: vi.fn(),
  })),
}))

// ─── SUT ──────────────────────────────────────────────────────────────

import { ensureSessionOpen } from '../../src/services/session-lifecycle'

describe('Claude V2 路由 (Phase 1)', () => {
  beforeEach(() => {
    mockBuildAgentSdkOptions.mockClear()
    mockCreateSession.mockClear()
    mockRegistryOpenSession.mockClear()
    mockAgentIdRef.current = 'test-agent'
  })

  it('agent id 无 -claude-v2 后缀 → 走 legacy 路径', async () => {
    mockAgentIdRef.current = 'test-agent'

    await ensureSessionOpen(mockRegistry(), 's1')

    expect(mockBuildAgentSdkOptions).toHaveBeenCalledOnce()
    expect(mockCreateSession).not.toHaveBeenCalled()
    expect(mockRegistryOpenSession).toHaveBeenCalledWith(
      expect.objectContaining({
        options: expect.any(Object),
        sessionId: 's1',
      }),
    )
  })

  it('agent id 以 -claude-v2 结尾 → 走 V2 路径', async () => {
    mockAgentIdRef.current = 'test-agent-claude-v2'
    mockCreateSession.mockResolvedValue({
      sessionId: 's1',
      messages: async function* () {
        yield* [] as never[]
      },
      interrupt: vi.fn(),
      close: vi.fn(),
    })

    await ensureSessionOpen(mockRegistry(), 's1')

    expect(mockCreateSession).toHaveBeenCalledOnce()
    expect(mockBuildAgentSdkOptions).not.toHaveBeenCalled()
    expect(mockRegistryOpenSession).toHaveBeenCalledWith(
      expect.objectContaining({
        runtimeSession: expect.any(Object),
        runtimeType: 'claude',
        sessionId: 's1',
      }),
    )
  })
})

/** 构造 mock registry（每次调用创建新对象，确保断言独立） */
function mockRegistry() {
  return {
    // 模拟生产路径：placeholder 已注册（preparing），ensureSessionOpen 第四层复用它 doOpen
    get: vi.fn(() => ({ status: 'preparing' }) as never),
    openSession: mockRegistryOpenSession,
    markTurnRunning: vi.fn(),
    registerPlaceholder: vi.fn(),
    attachTurnQueue: vi.fn(() => new TurnQueue()),
    close: vi.fn().mockResolvedValue(undefined),
  } as never
}
