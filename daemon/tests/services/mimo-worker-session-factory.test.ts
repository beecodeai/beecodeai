import { beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  createScope: vi.fn(),
  unregisterScope: vi.fn(),
  createWorker: vi.fn(),
  updateRuntimeSessionId: vi.fn(),
  getRuntime: vi.fn(),
}))

vi.mock('../../src/resources/resource-guard-singleton.js', () => ({
  getResourceGuard: () => ({
    createScope: mocks.createScope,
    unregisterScope: mocks.unregisterScope,
  }),
}))
vi.mock('../../src/runtime/worker/runtime-worker-factory.js', () => ({
  createRuntimeWorkerSession: (...args: unknown[]) => mocks.createWorker(...args),
}))
vi.mock('../../src/db/sessions.js', () => ({
  updateRuntimeSessionId: (...args: unknown[]) => mocks.updateRuntimeSessionId(...args),
}))
vi.mock('../../src/runtime/manager.js', () => ({
  getRuntimeManager: () => ({ getRuntime: mocks.getRuntime }),
}))
vi.mock('../../src/services/event-consumer.js', () => ({
  consumeEvents: async function* () {},
}))

import { createRuntimeSession } from '../../src/services/runtime-session-factory'

describe('runtime session factory MiMo routing', () => {
  const workerHandle = {
    runtimeSessionId: 'mimo-native',
    prompt: vi.fn(),
    interrupt: vi.fn(),
    close: vi.fn(),
  }
  const localSession = {
    ...workerHandle,
    sessionId: 'daemon-session',
    messages: async function* () {},
  }

  beforeEach(() => {
    vi.clearAllMocks()
    mocks.createScope.mockResolvedValue({
      sessionId: 'daemon-session',
      kill: vi.fn(),
      close: vi.fn(),
    })
    mocks.createWorker.mockResolvedValue({
      handle: workerHandle,
      messageStorePath: '/messages.sqlite',
      activate: vi.fn(),
      abort: vi.fn(),
    })
    mocks.getRuntime.mockReturnValue({ createSession: vi.fn().mockResolvedValue(localSession) })
  })

  it('opens mimocode through the managed Worker path instead of a daemon-local runtime', async () => {
    const registry = {
      openWorkerSession: vi.fn(),
      openSession: vi.fn(() => ({ session: localSession })),
      setPromptDriver: vi.fn(),
      markSessionFailed: vi.fn(),
    }

    await createRuntimeSession({
      registry: registry as never,
      sessionId: 'daemon-session',
      agentId: 'agent-a',
      taskId: 'task-a',
      workdir: '/workspace/a',
      context: undefined,
      providerEnv: { OPENCODE_PROVIDER_ID: 'provider-a' },
      firstPromptContext: {
        task: {} as never,
        repoCredentialIds: [],
        taskCredentialIds: [],
        taskReferencedRepoIds: [],
        isResume: true,
      },
      turnQueue: {} as never,
      runtimeType: 'mimocode',
      isResume: true,
      runtimeSessionId: 'mimo-old',
      db: {} as never,
    })

    expect(mocks.createWorker).toHaveBeenCalledWith(
      expect.objectContaining({ runtimeType: 'mimocode', runtimeSessionId: 'mimo-old' }),
    )
    expect(registry.openWorkerSession).toHaveBeenCalledWith(
      expect.objectContaining({ runtimeType: 'mimocode', runtimeSession: workerHandle }),
    )
    expect(mocks.getRuntime).not.toHaveBeenCalled()
  })
})
