/** Codex managed Worker resume/new decision integration. */

import { beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  getSession: vi.fn(),
  getLastConsumedEventId: vi.fn(() => 0),
  createRuntimeSession: vi.fn(),
  computeSdkResume: vi.fn((runtimeSessionId: string | null) => Boolean(runtimeSessionId)),
}))

vi.mock('../../src/db/sessions.js', () => ({
  getSession: mocks.getSession,
  getLastConsumedEventId: mocks.getLastConsumedEventId,
  openSession: vi.fn(),
  closeSession: vi.fn(),
  updateConsumedEventId: vi.fn(),
}))
vi.mock('../../src/computer/config', () => ({
  readComputerConfig: vi.fn(async () => ({
    valid: true,
    config: { server_url: 'https://server.example.test' },
  })),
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
    description: '',
    workflow_stage: 'developing',
    privileged_mode: false,
    repo_id: 'r1',
    agent_ids: ['test-agent'],
    credential_ids: [],
    referenced_repo_ids: [],
    is_recurring: false,
    recurrence_rule: null,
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
    env: { OPENAI_API_KEY: 'sk-test', OPENAI_MODEL: 'gpt-4' },
  })),
}))
vi.mock('../../src/handlers/task-event-query.js', () => ({ listTaskEvents: vi.fn(() => []) }))
vi.mock('../../src/handlers/broadcast.js', () => ({
  broadcastSessionCreated: vi.fn(),
  broadcastSessionUpdated: vi.fn(),
  broadcastTaskEvent: vi.fn(),
}))
vi.mock('../../src/runtime/manager.js', () => ({
  BUILTIN_MODEL_RUNTIME_TYPES: new Set<string>(),
  getRuntimeManager: vi.fn(() => ({ requireSupported: vi.fn() })),
  isOpencodeFamily: vi.fn(() => false),
}))
vi.mock('../../src/services/runtime-session-factory.js', () => ({
  computeSdkResume: (...args: unknown[]) => mocks.computeSdkResume(...args),
  createRuntimeSession: (...args: unknown[]) => mocks.createRuntimeSession(...args),
}))
vi.mock('../../src/services/session-failure.js', () => ({ markSessionFailed: vi.fn() }))
vi.mock('../../src/services/real-bin.js', () => ({ renderGuardWrappers: vi.fn() }))
vi.mock('../../src/services/task-subvolume.js', () => ({ ensureTaskSubvolume: vi.fn() }))
vi.mock('../../src/services/session-status.js', () => ({
  toSessionRowOut: (_registry: unknown, row: unknown) => row,
}))
vi.mock('../../src/services/agent-memory.js', () => ({
  getEffectiveAgentMemory: vi.fn(() => '<agent_memory>codex-memory</agent_memory>'),
}))
vi.mock('../../src/handlers/task-event.js', () => ({
  handleTaskEvent: vi.fn(),
  handleTaskEventSync: vi.fn(),
}))

const registryHolder = vi.hoisted(() => ({ current: null as never }))
vi.mock('../../src/session/registry-instance.js', () => ({
  getRegistry: () => registryHolder.current,
}))

import { openSessionRuntime } from '../../src/services/session-lifecycle'
import { SessionRegistry } from '../../src/session/registry'

function makeDbSession(runtimeSessionId: string | null) {
  return {
    id: 's-codex',
    task_id: 't1',
    agent_id: 'test-agent',
    workdir: '/tmp/w',
    runtime_type: 'codex',
    runtime_session_id: runtimeSessionId,
    last_consumed_event_id: 0,
    created_at: 1000,
    ended_at: null,
  } as never
}

describe('openCodexSession managed Worker routing', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    registryHolder.current = new SessionRegistry({ idleTimeoutMs: 0 }) as never
    mocks.createRuntimeSession.mockResolvedValue([])
  })

  it('passes a persisted thread ID directly to the Worker without a daemon app-server probe', async () => {
    mocks.getSession.mockReturnValue(makeDbSession('thread-old'))

    await openSessionRuntime(registryHolder.current, 's-codex')

    expect(mocks.computeSdkResume).toHaveBeenCalledWith('thread-old', '/tmp/w', 'codex', 't1')
    expect(mocks.createRuntimeSession).toHaveBeenCalledWith(
      expect.objectContaining({
        runtimeType: 'codex',
        isResume: true,
        runtimeSessionId: 'thread-old',
        context: expect.objectContaining({
          agentMemory: '<agent_memory>codex-memory</agent_memory>',
        }),
      }),
    )
  })

  it('starts a new Worker thread when no persisted runtime session exists', async () => {
    mocks.getSession.mockReturnValue(makeDbSession(null))

    await openSessionRuntime(registryHolder.current, 's-codex')

    expect(mocks.createRuntimeSession).toHaveBeenCalledWith(
      expect.objectContaining({
        runtimeType: 'codex',
        isResume: false,
        runtimeSessionId: undefined,
      }),
    )
  })

  it('passes the model provider ID into the Worker-owned catalog path', async () => {
    mocks.getSession.mockReturnValue(makeDbSession(null))

    await openSessionRuntime(registryHolder.current, 's-codex')

    expect(mocks.createRuntimeSession).toHaveBeenCalledWith(
      expect.objectContaining({ modelProviderId: 'p1' }),
    )
  })
})
