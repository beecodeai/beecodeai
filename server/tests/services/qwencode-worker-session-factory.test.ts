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

describe('runtime session factory Qwen routing', () => {
  const workerHandle = {
    runtimeSessionId: 'qwen-native',
    prompt: vi.fn(),
    interrupt: vi.fn(),
    close: vi.fn(),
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
  })

  it('opens qwencode through the managed Worker path instead of loading a daemon-local SDK', async () => {
    const registry = {
      openWorkerSession: vi.fn(),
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
      providerEnv: { OPENAI_API_KEY: 'key-a' },
      firstPromptContext: {
        task: {} as never,
        repoCredentialIds: [],
        taskCredentialIds: [],
        taskReferencedRepoIds: [],
        isResume: true,
      },
      turnQueue: {} as never,
      runtimeType: 'qwencode',
      isResume: true,
      runtimeSessionId: 'qwen-old',
      db: {} as never,
    })

    expect(mocks.createWorker).toHaveBeenCalledWith(
      expect.objectContaining({ runtimeType: 'qwencode', runtimeSessionId: 'qwen-old' }),
    )
    expect(registry.openWorkerSession).toHaveBeenCalledWith(
      expect.objectContaining({ runtimeType: 'qwencode', runtimeSession: workerHandle }),
    )
    expect(mocks.getRuntime).not.toHaveBeenCalled()
  })

  it('opens codebuddy through the managed Worker path instead of loading a daemon-local SDK', async () => {
    const registry = {
      openWorkerSession: vi.fn(),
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
      providerEnv: { CODEBUDDY_API_KEY: 'key-a', CODEBUDDY_BASE_URL: 'https://provider-a.test' },
      firstPromptContext: {
        task: {} as never,
        repoCredentialIds: [],
        taskCredentialIds: [],
        taskReferencedRepoIds: [],
        isResume: true,
      },
      turnQueue: {} as never,
      runtimeType: 'codebuddy',
      isResume: true,
      runtimeSessionId: 'codebuddy-old',
      db: {} as never,
    })

    expect(mocks.createWorker).toHaveBeenCalledWith(
      expect.objectContaining({ runtimeType: 'codebuddy', runtimeSessionId: 'codebuddy-old' }),
    )
    expect(registry.openWorkerSession).toHaveBeenCalledWith(
      expect.objectContaining({ runtimeType: 'codebuddy', runtimeSession: workerHandle }),
    )
    expect(mocks.getRuntime).not.toHaveBeenCalled()
  })

  it('opens claude through the managed Worker path instead of loading a daemon-local SDK', async () => {
    const registry = {
      openWorkerSession: vi.fn(),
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
      providerEnv: { ANTHROPIC_AUTH_TOKEN: 'key-a' },
      firstPromptContext: {
        task: {} as never,
        repoCredentialIds: [],
        taskCredentialIds: [],
        taskReferencedRepoIds: [],
        isResume: true,
      },
      turnQueue: {} as never,
      runtimeType: 'claude',
      isResume: true,
      runtimeSessionId: 'claude-old',
      db: {} as never,
    })

    expect(mocks.createWorker).toHaveBeenCalledWith(
      expect.objectContaining({ runtimeType: 'claude', runtimeSessionId: 'claude-old' }),
    )
    expect(registry.openWorkerSession).toHaveBeenCalledWith(
      expect.objectContaining({ runtimeType: 'claude', runtimeSession: workerHandle }),
    )
    expect(mocks.getRuntime).not.toHaveBeenCalled()
  })
})
