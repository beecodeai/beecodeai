import { beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  runtimeType: 'pi',
  abandonSession: vi.fn(),
  createSession: vi.fn(),
  createRuntimeSession: vi.fn(),
  markSessionFailed: vi.fn(),
  broadcastSessionCreated: vi.fn(),
  broadcastSessionUpdated: vi.fn(),
}))

vi.mock('../../src/computer/config', () => ({
  readComputerConfig: vi.fn(async () => ({
    valid: true,
    config: { server_url: 'https://server.example.test' },
  })),
}))
vi.mock('../../src/db/database', () => ({ getDatabase: () => ({}) }))
vi.mock('../../src/db/sessions', () => ({
  getSession: vi.fn((_db, id: string) =>
    id === 'old'
      ? {
          id: 'old',
          task_id: 't1',
          agent_id: 'a1',
          workdir: '/work',
          runtime_type: mocks.runtimeType,
          runtime_session_id: 'pi-native-old',
          last_consumed_event_id: 0,
          created_at: 1,
          ended_at: null,
          ended_reason: null,
        }
      : undefined,
  ),
  getLastConsumedEventId: vi.fn(() => 0),
  openSession: vi.fn(),
  closeSession: vi.fn(),
  abandonSession: mocks.abandonSession,
  createSession: mocks.createSession,
}))
vi.mock('../../src/db/agents', () => ({
  getAgent: () => ({
    id: 'a1',
    display_name: 'Agent',
    description: '',
    provider_id: 'p1',
    runtime_type: mocks.runtimeType,
    builtin_model: null,
  }),
}))
vi.mock('../../src/db/tasks', () => ({
  getTask: () => ({
    id: 't1',
    title: 'Task',
    description: '',
    workflow_stage: 'developing',
    privileged_mode: false,
    repo_id: null,
    credential_ids: [],
    referenced_repo_ids: [],
    is_recurring: false,
    recurrence_rule: null,
  }),
}))
vi.mock('../../src/db/repos', () => ({ getRepo: () => undefined }))
vi.mock('../../src/db/model-providers', () => ({
  getModelProvider: () => ({
    id: 'p1',
    env: { OPENAI_API_KEY: 'key', OPENAI_MODEL: 'model', OPENAI_BASE_URL: 'url' },
  }),
}))
vi.mock('../../src/handlers/task-event-query', () => ({ listTaskEvents: () => [] }))
vi.mock('../../src/handlers/broadcast', () => ({
  broadcastSessionCreated: mocks.broadcastSessionCreated,
  broadcastSessionUpdated: mocks.broadcastSessionUpdated,
}))
vi.mock('../../src/runtime/manager', () => ({
  BUILTIN_MODEL_RUNTIME_TYPES: new Set<string>(),
  getRuntimeManager: () => ({ requireSupported: vi.fn() }),
  isOpencodeFamily: () => false,
}))
vi.mock('../../src/services/runtime-session-factory', () => ({
  computeSdkResume: vi.fn((runtimeSessionId: string | null) => Boolean(runtimeSessionId)),
  createRuntimeSession: mocks.createRuntimeSession,
}))
vi.mock('../../src/services/session-failure', () => ({
  markSessionFailed: mocks.markSessionFailed,
}))
vi.mock('../../src/services/real-bin', () => ({ renderGuardWrappers: vi.fn() }))
vi.mock('../../src/services/task-subvolume', () => ({ ensureTaskSubvolume: vi.fn() }))
vi.mock('../../src/services/session-status', () => ({
  toSessionRowOut: (_registry: unknown, row: unknown) => row,
}))

import { RuntimeWorkerResumeInvalidError } from '../../src/runtime/worker/runtime-worker-factory'
import { openSessionRuntime } from '../../src/services/session-lifecycle'
import { SessionRegistry } from '../../src/session/registry'

describe('Pi Worker resume replacement', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.createRuntimeSession.mockReset()
    mocks.runtimeType = 'pi'
    mocks.abandonSession.mockReturnValue({ id: 'old', ended_reason: 'abandoned' })
    mocks.createSession.mockImplementation((_db, input) => ({
      ...input,
      runtime_session_id: null,
      ended_at: null,
      ended_reason: null,
      created_at: 2,
    }))
  })

  it('abandons only the invalid resumed session and opens a fresh daemon session', async () => {
    const registry = new SessionRegistry({ idleTimeoutMs: 0 })
    mocks.createRuntimeSession
      .mockRejectedValueOnce(new RuntimeWorkerResumeInvalidError('corrupt', 'invalid Pi session'))
      .mockImplementationOnce(async ({ registry: activeRegistry, sessionId }) => {
        activeRegistry.get(sessionId)!.status = 'idle'
        return []
      })

    await openSessionRuntime(registry, 'old')

    expect(mocks.abandonSession).toHaveBeenCalledWith(expect.anything(), 'old')
    expect(mocks.createRuntimeSession).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({
        sessionId: 'old',
        isResume: true,
        runtimeSessionId: 'pi-native-old',
      }),
    )
    const replacementId = mocks.createSession.mock.calls[0][1].id as string
    expect(replacementId).not.toBe('old')
    expect(mocks.createRuntimeSession).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({
        sessionId: replacementId,
        isResume: false,
        runtimeSessionId: undefined,
      }),
    )
    expect(registry.get('old')).toBeUndefined()
    expect(registry.get(replacementId)?.status).toBe('idle')
    expect(mocks.broadcastSessionCreated).toHaveBeenCalledOnce()
  })

  it('abandons a Kimi resume-invalid session and opens a fresh Kimi daemon session', async () => {
    mocks.runtimeType = 'kimicode'
    const registry = new SessionRegistry({ idleTimeoutMs: 0 })
    mocks.createRuntimeSession
      .mockRejectedValueOnce(
        new RuntimeWorkerResumeInvalidError('not_found', 'missing Kimi session'),
      )
      .mockImplementationOnce(async ({ registry: activeRegistry, sessionId }) => {
        activeRegistry.get(sessionId)!.status = 'idle'
        return []
      })

    await openSessionRuntime(registry, 'old')

    const replacementId = mocks.createSession.mock.calls[0][1].id as string
    expect(mocks.createRuntimeSession).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({
        sessionId: 'old',
        runtimeType: 'kimicode',
        isResume: true,
        runtimeSessionId: 'pi-native-old',
      }),
    )
    expect(mocks.createSession).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ runtime_type: 'kimicode' }),
    )
    expect(mocks.createRuntimeSession).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({
        sessionId: replacementId,
        runtimeType: 'kimicode',
        isResume: false,
        runtimeSessionId: undefined,
      }),
    )
  })

  it('abandons an explicitly missing OpenCode V2 session and opens a fresh managed Worker session', async () => {
    mocks.runtimeType = 'opencode'
    const registry = new SessionRegistry({ idleTimeoutMs: 0 })
    mocks.createRuntimeSession
      .mockRejectedValueOnce(
        new RuntimeWorkerResumeInvalidError('not_found', 'missing OpenCode V2 session'),
      )
      .mockImplementationOnce(async ({ registry: activeRegistry, sessionId }) => {
        activeRegistry.get(sessionId)!.status = 'idle'
        return []
      })

    await openSessionRuntime(registry, 'old')

    const replacementId = mocks.createSession.mock.calls[0][1].id as string
    expect(mocks.createRuntimeSession).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({
        sessionId: 'old',
        runtimeType: 'opencode',
        isResume: true,
        runtimeSessionId: 'pi-native-old',
      }),
    )
    expect(mocks.createSession).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ runtime_type: 'opencode' }),
    )
    expect(mocks.createRuntimeSession).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({
        sessionId: replacementId,
        runtimeType: 'opencode',
        isResume: false,
        runtimeSessionId: undefined,
      }),
    )
  })

  it('abandons a Goose not_found session and opens a fresh Goose managed Worker session', async () => {
    mocks.runtimeType = 'goose'
    const registry = new SessionRegistry({ idleTimeoutMs: 0 })
    mocks.createRuntimeSession
      .mockRejectedValueOnce(
        new RuntimeWorkerResumeInvalidError('not_found', 'Session not found: goose-session-id'),
      )
      .mockImplementationOnce(async ({ registry: activeRegistry, sessionId }) => {
        activeRegistry.get(sessionId)!.status = 'idle'
        return []
      })

    await openSessionRuntime(registry, 'old')

    expect(mocks.abandonSession).toHaveBeenCalledWith(expect.anything(), 'old')
    const replacementId = mocks.createSession.mock.calls[0][1].id as string
    expect(replacementId).not.toBe('old')
    expect(mocks.createRuntimeSession).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({
        sessionId: 'old',
        runtimeType: 'goose',
        isResume: true,
        runtimeSessionId: 'pi-native-old',
      }),
    )
    expect(mocks.createSession).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ runtime_type: 'goose' }),
    )
    expect(mocks.createRuntimeSession).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({
        sessionId: replacementId,
        runtimeType: 'goose',
        isResume: false,
        runtimeSessionId: undefined,
      }),
    )
  })

  it('keeps Goose auth/protocol errors fatal without replacement', async () => {
    mocks.runtimeType = 'goose'
    const registry = new SessionRegistry({ idleTimeoutMs: 0 })
    mocks.createRuntimeSession.mockRejectedValue(
      new Error('Goose ACP initialize timed out after 2000ms'),
    )

    await expect(openSessionRuntime(registry, 'old')).rejects.toThrow(
      'Goose ACP initialize timed out',
    )

    expect(mocks.abandonSession).not.toHaveBeenCalled()
    expect(mocks.createSession).not.toHaveBeenCalled()
    expect(mocks.markSessionFailed).toHaveBeenCalledWith(
      'old',
      expect.stringContaining('initialize timed out'),
    )
  })

  it('abandons an explicitly missing MiMo V1 session and opens a fresh managed Worker session', async () => {
    mocks.runtimeType = 'mimocode'
    const registry = new SessionRegistry({ idleTimeoutMs: 0 })
    mocks.createRuntimeSession
      .mockRejectedValueOnce(
        new RuntimeWorkerResumeInvalidError('not_found', 'missing MiMo V1 session'),
      )
      .mockImplementationOnce(async ({ registry: activeRegistry, sessionId }) => {
        activeRegistry.get(sessionId)!.status = 'idle'
        return []
      })

    await openSessionRuntime(registry, 'old')

    const replacementId = mocks.createSession.mock.calls[0][1].id as string
    expect(mocks.createSession).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ runtime_type: 'mimocode' }),
    )
    expect(mocks.createRuntimeSession).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({
        sessionId: replacementId,
        runtimeType: 'mimocode',
        isResume: false,
        runtimeSessionId: undefined,
      }),
    )
  })

  it('abandons an explicitly missing Qwen session and opens a fresh managed Worker session', async () => {
    mocks.runtimeType = 'qwencode'
    const registry = new SessionRegistry({ idleTimeoutMs: 0 })
    mocks.createRuntimeSession
      .mockRejectedValueOnce(
        new RuntimeWorkerResumeInvalidError('not_found', 'missing Qwen session'),
      )
      .mockImplementationOnce(async ({ registry: activeRegistry, sessionId }) => {
        activeRegistry.get(sessionId)!.status = 'idle'
        return []
      })

    await openSessionRuntime(registry, 'old')

    const replacementId = mocks.createSession.mock.calls[0][1].id as string
    expect(mocks.createSession).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ runtime_type: 'qwencode' }),
    )
    expect(mocks.createRuntimeSession).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({
        sessionId: replacementId,
        runtimeType: 'qwencode',
        isResume: false,
        runtimeSessionId: undefined,
      }),
    )
  })

  it('abandons an explicitly missing CodeBuddy session and opens a replacement whose ID is persisted by the Daemon', async () => {
    mocks.runtimeType = 'codebuddy'
    const registry = new SessionRegistry({ idleTimeoutMs: 0 })
    mocks.createRuntimeSession
      .mockRejectedValueOnce(
        new RuntimeWorkerResumeInvalidError('not_found', 'missing CodeBuddy session'),
      )
      .mockImplementationOnce(async ({ registry: activeRegistry, sessionId }) => {
        activeRegistry.get(sessionId)!.status = 'idle'
        return []
      })

    await openSessionRuntime(registry, 'old')

    const replacementId = mocks.createSession.mock.calls[0][1].id as string
    expect(mocks.abandonSession).toHaveBeenCalledWith(expect.anything(), 'old')
    expect(mocks.createSession).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ runtime_type: 'codebuddy' }),
    )
    expect(mocks.createRuntimeSession).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({
        sessionId: replacementId,
        runtimeType: 'codebuddy',
        isResume: false,
        runtimeSessionId: undefined,
      }),
    )
  })

  it('abandons an explicitly missing Claude session and opens a fresh managed Worker session', async () => {
    mocks.runtimeType = 'claude'
    const registry = new SessionRegistry({ idleTimeoutMs: 0 })
    mocks.createRuntimeSession
      .mockRejectedValueOnce(
        new RuntimeWorkerResumeInvalidError('not_found', 'missing Claude session'),
      )
      .mockImplementationOnce(async ({ registry: activeRegistry, sessionId }) => {
        activeRegistry.get(sessionId)!.status = 'idle'
        return []
      })

    await openSessionRuntime(registry, 'old')

    const replacementId = mocks.createSession.mock.calls[0][1].id as string
    expect(mocks.abandonSession).toHaveBeenCalledWith(expect.anything(), 'old')
    expect(mocks.createSession).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ runtime_type: 'claude' }),
    )
    expect(mocks.createRuntimeSession).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({
        sessionId: replacementId,
        runtimeType: 'claude',
        isResume: false,
        runtimeSessionId: undefined,
      }),
    )
  })

  it('abandons an explicitly missing Codex rollout and opens a fresh managed Worker session', async () => {
    mocks.runtimeType = 'codex'
    const registry = new SessionRegistry({ idleTimeoutMs: 0 })
    mocks.createRuntimeSession
      .mockRejectedValueOnce(
        new RuntimeWorkerResumeInvalidError('not_found', 'missing Codex rollout'),
      )
      .mockImplementationOnce(async ({ registry: activeRegistry, sessionId }) => {
        activeRegistry.get(sessionId)!.status = 'idle'
        return []
      })

    await openSessionRuntime(registry, 'old')

    const replacementId = mocks.createSession.mock.calls[0][1].id as string
    expect(mocks.abandonSession).toHaveBeenCalledWith(expect.anything(), 'old')
    expect(mocks.createRuntimeSession).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({
        sessionId: 'old',
        runtimeType: 'codex',
        isResume: true,
        runtimeSessionId: 'pi-native-old',
      }),
    )
    expect(mocks.createSession).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ runtime_type: 'codex' }),
    )
    expect(mocks.createRuntimeSession).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({
        sessionId: replacementId,
        runtimeType: 'codex',
        isResume: false,
        runtimeSessionId: undefined,
      }),
    )
  })

  it('keeps Codex auth/provider/network failures fatal without replacing history', async () => {
    mocks.runtimeType = 'codex'
    const registry = new SessionRegistry({ idleTimeoutMs: 0 })
    mocks.createRuntimeSession.mockRejectedValue(new Error('Codex app-server 401 unauthorized'))

    await expect(openSessionRuntime(registry, 'old')).rejects.toThrow('401 unauthorized')

    expect(mocks.abandonSession).not.toHaveBeenCalled()
    expect(mocks.createSession).not.toHaveBeenCalled()
    expect(mocks.markSessionFailed).toHaveBeenCalledWith(
      'old',
      expect.stringContaining('401 unauthorized'),
    )
  })

  it('keeps auth/provider/network failures fatal without creating a replacement', async () => {
    const registry = new SessionRegistry({ idleTimeoutMs: 0 })
    mocks.createRuntimeSession.mockRejectedValue(new Error('401 unauthorized provider'))

    await expect(openSessionRuntime(registry, 'old')).rejects.toThrow('401 unauthorized provider')

    expect(mocks.abandonSession).not.toHaveBeenCalled()
    expect(mocks.createSession).not.toHaveBeenCalled()
    expect(mocks.markSessionFailed).toHaveBeenCalledWith(
      'old',
      expect.stringContaining('401 unauthorized provider'),
    )
  })
})
