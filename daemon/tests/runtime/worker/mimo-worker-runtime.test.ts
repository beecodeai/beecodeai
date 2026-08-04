import { beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  request: vi.fn(),
  register: vi.fn(),
  unregister: vi.fn(),
  supervisorOptions: undefined as unknown,
}))

vi.mock('../../../src/services/task-paths.js', () => ({
  taskSessionsDir: () => '/sessions/task-a',
}))
vi.mock('../../../src/services/runtime-env.js', () => ({
  buildRuntimeEnv: () => ({ PATH: '/worker/bin' }),
}))
vi.mock('../../../src/runtime/worker/runtime-worker-registry.js', () => ({
  runtimeWorkerRegistry: { register: mocks.register, unregister: mocks.unregister },
}))
vi.mock('../../../src/runtime/worker/worker-http-client.js', () => ({
  WorkerHttpClient: class {
    request = mocks.request
  },
}))
vi.mock('../../../src/runtime/worker/runtime-worker-supervisor.js', () => ({
  RuntimeWorkerSupervisor: class {
    readonly controlSignal = new AbortController().signal
    constructor(options: unknown) {
      mocks.supervisorOptions = options
    }
    async startWhenReady(onStart: (port: number) => Promise<unknown>): Promise<unknown> {
      return onStart(4321)
    }
    async activate(): Promise<void> {}
    async shutdown<T>(close: () => Promise<T>): Promise<T> {
      return close()
    }
    getCleanupOutcome(): undefined {
      return undefined
    }
  },
}))

import {
  createRuntimeWorkerSession,
  setRuntimeWorkerDaemonBaseUrl,
} from '../../../src/runtime/worker/runtime-worker-factory'

describe('createRuntimeWorkerSession MiMo routing', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    setRuntimeWorkerDaemonBaseUrl('http://127.0.0.1:3000')
    mocks.request.mockResolvedValue({ status: 'started', runtimeSessionId: 'mimo-native' })
  })

  it('sends a mimocode /start config and exposes the real Worker session ID', async () => {
    const worker = await createRuntimeWorkerSession({
      registry: {
        failWorkerSession: vi.fn(),
        projectWorkerMessages: vi.fn(),
      } as never,
      scope: {
        sessionId: 'daemon-session',
        attachPid: vi.fn(),
        waitUntilEmpty: vi.fn(),
        kill: vi.fn(),
        close: vi.fn(),
      },
      sessionId: 'daemon-session',
      taskId: 'task-a',
      agentId: 'agent-a',
      workdir: '/workspace/a',
      context: undefined,
      providerEnv: { OPENCODE_PROVIDER_ID: 'provider-a' },
      runtimeSessionId: 'mimo-old',
      runtimeType: 'mimocode' as never,
    })

    expect(mocks.request).toHaveBeenCalledWith(
      '/start',
      expect.objectContaining({
        runtimeType: 'mimocode',
        runtimeSessionId: 'mimo-old',
        providerEnv: { OPENCODE_PROVIDER_ID: 'provider-a' },
      }),
      expect.any(AbortSignal),
    )
    expect(worker.handle.runtimeSessionId).toBe('mimo-native')
  })

  it('sends Qwen provider and resume state through /start', async () => {
    mocks.request.mockResolvedValueOnce({ status: 'started', runtimeSessionId: 'qwen-native' })

    const worker = await createRuntimeWorkerSession({
      registry: {
        failWorkerSession: vi.fn(),
        projectWorkerMessages: vi.fn(),
      } as never,
      scope: {
        sessionId: 'daemon-session',
        attachPid: vi.fn(),
        waitUntilEmpty: vi.fn(),
        kill: vi.fn(),
        close: vi.fn(),
      },
      sessionId: 'daemon-session',
      taskId: 'task-a',
      agentId: 'agent-a',
      workdir: '/workspace/a',
      context: undefined,
      providerEnv: {
        OPENAI_API_KEY: 'key-a',
        OPENAI_BASE_URL: 'https://provider-a.example/v1',
        OPENAI_MODEL: 'model-a',
      },
      runtimeSessionId: 'qwen-old',
      runtimeType: 'qwencode' as never,
    })

    expect(mocks.request).toHaveBeenCalledWith(
      '/start',
      expect.objectContaining({
        runtimeType: 'qwencode',
        runtimeSessionId: 'qwen-old',
        providerEnv: expect.objectContaining({ OPENAI_API_KEY: 'key-a' }),
      }),
      expect.any(AbortSignal),
    )
    expect(worker.handle.runtimeSessionId).toBe('qwen-native')
  })
})
