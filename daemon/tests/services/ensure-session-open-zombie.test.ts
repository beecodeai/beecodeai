/**
 * openSessionRuntime 僵尸 opening 自愈 — 端到端测试（Claude 路径）
 *
 * 构造真实链路：zombie opening entry → openSessionRuntime
 * → fall-through preparing → doOpen → idle
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

// ─── hoisted mocks ───────────────────────────────────────────────────

const {
  mockGetSession,
  mockCloseSession,
  mockGetLastConsumedEventId,
  mockUpdateConsumedEventId,
  mockCreateRuntimeWorkerSession,
} = vi.hoisted(() => ({
  mockGetSession: vi.fn(),
  mockCloseSession: vi.fn(),
  mockGetLastConsumedEventId: vi.fn(() => 0),
  mockUpdateConsumedEventId: vi.fn(),
  mockCreateRuntimeWorkerSession: vi.fn(),
}))

// DB sessions
vi.mock('../../src/db/sessions', () => ({
  getSession: mockGetSession,
  closeSession: mockCloseSession,
  getLastConsumedEventId: mockGetLastConsumedEventId,
  updateConsumedEventId: mockUpdateConsumedEventId,
  updateRuntimeSessionId: vi.fn(),
  openSession: vi.fn(),
}))

vi.mock('../../src/computer/config', () => ({
  readComputerConfig: vi.fn(async () => ({
    valid: true,
    config: { server_url: 'https://server.example.test' },
  })),
}))
vi.mock('../../src/db/database', () => ({ getDatabase: vi.fn(() => ({})) }))
vi.mock('../../src/db/session-checkpoints', () => ({
  advanceConsumedEventId: vi.fn(),
  getOrCreateSessionCheckpoint: vi.fn(() => ({ last_consumed_event_id: 0 })),
}))
vi.mock('../../src/services/agent-memory', () => ({ getEffectiveAgentMemory: vi.fn(() => '') }))
vi.mock('../../src/runtime/worker/runtime-worker-factory', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/runtime/worker/runtime-worker-factory')>()),
  createRuntimeWorkerSession: mockCreateRuntimeWorkerSession,
}))
vi.mock('../../src/session/message-store/sqlite-store', () => ({
  SessionMessageReader: class {
    maxSeq(): number {
      return 0
    }
    listAfter(): never[] {
      return []
    }
    close(): void {}
  },
}))

// DB agents
vi.mock('../../src/db/agents', () => ({
  getAgent: vi.fn(() => ({
    id: 'test-agent',
    display_name: 'Test Agent',
    description: 'Test',
    provider_id: 'p1',
    runtime_type: 'claude',
  })),
}))

// DB tasks
vi.mock('../../src/db/tasks', () => ({
  getTask: vi.fn(() => ({
    id: 't1',
    title: 'Test Task',
    repo_id: 'r1',
    agent_ids: ['test-agent'],
  })),
}))

// DB repos
vi.mock('../../src/db/repos', () => ({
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

// DB model_providers
vi.mock('../../src/db/model-providers', () => ({
  getModelProvider: vi.fn(() => ({
    id: 'p1',
    env: { ANTHROPIC_AUTH_TOKEN: 'sk-test', ANTHROPIC_MODEL: 'claude-test' },
  })),
}))

// Claude SDK
vi.mock('@anthropic-ai/claude-agent-sdk', () => ({
  query: vi.fn(() => ({
    [Symbol.asyncIterator]: async function* () {
      // 让 consumer 运行时不要立即结束；yield 一条 result 让 turn 正常结束
      yield { type: 'result', subtype: 'success' }
    },
    interrupt: vi.fn(),
  })),
  getSessionInfo: vi.fn().mockResolvedValue({ sessionId: 's-zombie' }),
}))

// Runtime manager — getRuntime 返回 mock runtime（不再通过 new ClaudeRuntime()）
const mockClaudeSession = {
  sessionId: 's-zombie',
  runtimeSessionId: 's-zombie',
  messages: async function* () {
    await new Promise(() => {}) // 永不结束
  } as unknown as () => AsyncIterable<unknown>,
  interrupt: vi.fn(),
  close: vi.fn(),
}
vi.mock('../../src/runtime/manager', () => ({
  getRuntimeManager: vi.fn(() => ({
    requireSupported: vi.fn(),
    getRuntime: vi.fn((type: string) =>
      type === 'claude'
        ? {
            id: 'claude',
            name: 'Claude Code',
            createSession: vi.fn().mockResolvedValue(mockClaudeSession),
            canResume: vi.fn().mockResolvedValue(false),
          }
        : undefined,
    ),
    listRegistered: vi.fn(() => ['claude']),
    listSupported: vi.fn(() => ['claude', 'codex', 'opencode']),
  })),
  isOpencodeFamily: vi.fn((type: string) => type === 'opencode' || type === 'mimocode'),
  runtimeToServeCommand: vi.fn((type: string) => (type === 'mimocode' ? 'mimo' : type)),
}))

// registry 持有真实实例
const registryHolder = vi.hoisted(() => ({ current: null as never }))
vi.mock('../../src/session/registry-instance', () => ({
  getRegistry: () => registryHolder.current,
}))

// task events
vi.mock('../../src/handlers/task-event-query', () => ({
  listTaskEvents: vi.fn(() => []),
}))
vi.mock('../../src/handlers/task-event', () => ({
  handleTaskEvent: vi.fn(),
  handleTaskEventSync: vi.fn(),
}))

// broadcast
vi.mock('../../src/handlers/broadcast', () => ({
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
    id: 's-zombie',
    task_id: 't1',
    agent_id: 'test-agent',
    workdir: '/tmp/w',
    runtime_type: 'claude',
    runtime_session_id: null,
    last_consumed_event_id: 0,
    created_at: 1000,
    ended_at: null,
    ...overrides,
  } as never
}

// ─── tests ───────────────────────────────────────────────────────────

describe('openSessionRuntime: zombie opening → fall-through → idle（端到端）', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    registryHolder.current = new SessionRegistryImpl({ idleTimeoutMs: 0 }) as never
    // 默认：session 未关闭（ended_at=null），走第四层正常 open 路径
    mockGetSession.mockReturnValue(makeDbSession({ ended_at: null }))
    mockCloseSession.mockReturnValue(undefined)
    mockCreateRuntimeWorkerSession.mockResolvedValue({
      handle: {
        runtimeSessionId: 's-zombie',
        prompt: vi.fn().mockResolvedValue({ disposition: 'started-turn' }),
        interrupt: vi.fn(),
        close: vi.fn(),
        getContextUsage: vi.fn(),
      },
      messageStorePath: '/tmp/s-zombie.sqlite',
      activate: vi.fn(),
      abort: vi.fn(),
      warnings: [],
    })
  })

  afterEach(() => {
    if (registry().get('s-zombie')) {
      registry().failWorkerSession('s-zombie', new Error('test cleanup'))
    }
  })

  it('僵尸 opening（openingPromise=undefined）→ fall-through → idle', async () => {
    const reg = registry()

    // 构造僵尸 entry：opening 状态但无 openingPromise
    reg.registerPlaceholder('s-zombie')
    expect(reg.get('s-zombie')!.status).toBe('preparing')
    reg.get('s-zombie')!.status = 'opening'
    // openingPromise 不存在 — 模拟上一次 doOpen 失败后 finally 清空

    // 调用 openSessionRuntime
    await openSessionRuntime(reg, 's-zombie')

    // 验证：从僵尸 opening fall-through → 正常 open → idle
    const entry = reg.get('s-zombie')
    expect(entry).toBeDefined()
    expect(entry!.status).toBe('idle')
    expect(entry!.session).toBeDefined()
  })

  it('僵尸 opening + session 已关闭 → fall-through → reopen → idle', async () => {
    const reg = registry()

    reg.registerPlaceholder('s-zombie')
    reg.get('s-zombie')!.status = 'opening'

    // session 已设置 ended_at（关闭后 reopen 场景）
    mockGetSession.mockReturnValue(makeDbSession({ ended_at: 1234 }))

    await openSessionRuntime(reg, 's-zombie')

    const entry = reg.get('s-zombie')
    expect(entry).toBeDefined()
    expect(entry!.status).toBe('idle')
  })
})
