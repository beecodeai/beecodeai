import { beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  request: vi.fn(),
  register: vi.fn(),
  unregister: vi.fn(),
  supervisorOptions: undefined as unknown,
}))

vi.mock('../../../src/services/real-bin.js', () => ({ renderGuardWrappers: vi.fn() }))
vi.mock('../../../src/services/login-shell', () => ({
  getAgentWorkdirLoginEnvironment: vi.fn(async () => ({
    PATH: '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin',
  })),
}))
vi.mock('../../../src/services/task-paths.js', () => ({
  sessionStorePath: (_taskId, sessionId) => `/session-stores/task-a/${sessionId}.sqlite`,
  taskSessionWrappersDir: () => '/sessions/task-a/wrappers',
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
    private readonly options: { startConfig: { runtimeType: string } }
    constructor(options: { startConfig: { runtimeType: string } }) {
      this.options = options
      mocks.supervisorOptions = options
    }
    async start(): Promise<unknown> {
      return {
        port: 4321,
        result: {
          status: 'started',
          sessionId: 585616,
          runtimeSessionId:
            this.options.startConfig.runtimeType === 'qwencode' ? 'qwen-native' : 'mimo-native',
        },
      }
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
    mocks.request.mockResolvedValue(null)
  })

  it('provides a mimocode bootstrap config and exposes the real Worker session ID', async () => {
    const worker = await createRuntimeWorkerSession({
      serverUrl: 'https://server.example.test',
      registry: {
        failWorkerSession: vi.fn(),
        projectWorkerMessages: vi.fn(),
      } as never,
      scope: {
        sessionId: 585616,
        attachPid: vi.fn(),
        waitUntilEmpty: vi.fn(),
        kill: vi.fn(),
        close: vi.fn(),
      },
      sessionId: 585616,
      taskId: 1019,
      agentId: 529838,
      workdir: '/workspace/a',
      context: undefined,
      providerEnv: { OPENCODE_PROVIDER_ID: 'provider-a' },
      runtimeSessionId: 'mimo-old',
      runtimeType: 'mimocode' as never,
    })

    expect((mocks.supervisorOptions as { startConfig: unknown }).startConfig).toEqual(
      expect.objectContaining({
        runtimeType: 'mimocode',
        runtimeSessionId: 'mimo-old',
        providerEnv: { OPENCODE_PROVIDER_ID: 'provider-a' },
      }),
    )
    expect(worker.handle.runtimeSessionId).toBe('mimo-native')
  })

  it('provides Qwen provider and resume state through bootstrap', async () => {
    const worker = await createRuntimeWorkerSession({
      serverUrl: 'https://server.example.test',
      registry: {
        failWorkerSession: vi.fn(),
        projectWorkerMessages: vi.fn(),
      } as never,
      scope: {
        sessionId: 585616,
        attachPid: vi.fn(),
        waitUntilEmpty: vi.fn(),
        kill: vi.fn(),
        close: vi.fn(),
      },
      sessionId: 585616,
      taskId: 1019,
      agentId: 529838,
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

    expect((mocks.supervisorOptions as { startConfig: unknown }).startConfig).toEqual(
      expect.objectContaining({
        runtimeType: 'qwencode',
        runtimeSessionId: 'qwen-old',
        providerEnv: expect.objectContaining({ OPENAI_API_KEY: 'key-a' }),
      }),
    )
    expect(worker.handle.runtimeSessionId).toBe('qwen-native')
  })
})
