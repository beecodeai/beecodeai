import { beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  request: vi.fn(),
  spawn: vi.fn(() => ({ pid: 12345, kill: vi.fn(() => true) })),
  supervisorOptions: undefined as unknown,
}))

vi.mock('node:child_process', async (importOriginal) => ({
  ...(await importOriginal<typeof import('node:child_process')>()),
  spawn: mocks.spawn,
}))
vi.mock('../../../src/env-config.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../src/env-config.js')>()),
  getBeecodeaiDir: () => '/daemon-data',
}))
vi.mock('../../../src/services/real-bin.js', () => ({ renderGuardWrappers: vi.fn() }))
vi.mock('../../../src/services/login-shell', () => ({
  getAgentWorkdirLoginEnvironment: vi.fn(async () => ({
    PATH: '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin',
  })),
}))
vi.mock('../../../src/services/task-paths.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../src/services/task-paths.js')>()),
  sessionStorePath: (_taskId, sessionId) => `/session-stores/task-a/${sessionId}.sqlite`,
  taskSessionWrappersDir: () => '/sessions/task-a/wrappers',
}))
vi.mock('../../../src/runtime/worker/runtime-worker-registry.js', () => ({
  runtimeWorkerRegistry: { register: vi.fn(), unregister: vi.fn() },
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
    async start(): Promise<unknown> {
      return {
        port: 4321,
        result: {
          status: 'started',
          sessionId: 585616,
          runtimeSessionId: 'codex-thread',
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

import { getBeecodeaiDir, getEnv } from '../../../src/env-config'
import {
  createRuntimeWorkerSession,
  setRuntimeWorkerDaemonBaseUrl,
} from '../../../src/runtime/worker/runtime-worker-factory'

describe('createRuntimeWorkerSession Codex environment isolation', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    setRuntimeWorkerDaemonBaseUrl('http://127.0.0.1:3000')
    mocks.request.mockResolvedValue(null)
  })

  it('passes provider config only in the private start payload and sanitizes the Worker root', async () => {
    const originalApiKey = process.env.OPENAI_API_KEY
    const originalBaseUrl = process.env.OPENAI_BASE_URL
    const originalModel = process.env.OPENAI_MODEL
    const originalToolSecret = process.env.MCP_TOOL_SECRET
    process.env.OPENAI_API_KEY = 'outer-provider-key'
    process.env.OPENAI_BASE_URL = 'https://outer-provider.test/v1'
    process.env.OPENAI_MODEL = 'outer-model'
    process.env.MCP_TOOL_SECRET = 'tool-secret-a'
    try {
      await createRuntimeWorkerSession({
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
          OPENAI_API_KEY: 'session-provider-key',
          OPENAI_BASE_URL: 'https://session-provider.test/v1',
          OPENAI_MODEL: 'session-model[128k]',
        },
        modelProviderId: 'provider-a',
        runtimeSessionId: 'thread-old',
        runtimeType: 'codex',
      })

      const startConfig = (mocks.supervisorOptions as { startConfig: unknown }).startConfig as {
        runtimeType: string
        runtimeSessionId: string
        modelProviderId: string
        codexCatalogDir: string
        runtimeEnv?: Record<string, string>
        providerEnv: Record<string, string>
      }
      expect(startConfig).toMatchObject({
        runtimeType: 'codex',
        runtimeSessionId: 'thread-old',
        modelProviderId: 'provider-a',
        codexCatalogDir: '/daemon-data/codex-catalogs',
        providerEnv: {
          OPENAI_API_KEY: 'session-provider-key',
          OPENAI_BASE_URL: 'https://session-provider.test/v1',
          OPENAI_MODEL: 'session-model[128k]',
        },
      })
      expect(startConfig.runtimeEnv).toBeUndefined()

      const supervisorOptions = mocks.supervisorOptions as { spawn(): unknown }
      supervisorOptions.spawn()
      const workerEnv = mocks.spawn.mock.calls[0][2].env as Record<string, string>
      expect(workerEnv.PATH).toBe('/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin')
      expect(workerEnv).not.toHaveProperty('BEECODEAI_AGENT_ID')
      expect(workerEnv).not.toHaveProperty('BEECODEAI_TASK_ID')
      expect(workerEnv.BEECODEAI_ENV).toBe(getEnv())
      expect(workerEnv.BEECODEAI_DIR).toBe(getBeecodeaiDir())
      expect(workerEnv).not.toHaveProperty('BEECODEAI_DB_PATH')
      expect(workerEnv).not.toHaveProperty('BEECODEAI_PORT')
      expect(workerEnv).not.toHaveProperty('PORT')
      expect(workerEnv).not.toHaveProperty('HOST')
      expect(workerEnv).not.toHaveProperty('MCP_TOOL_SECRET')
      expect(workerEnv).not.toHaveProperty('OPENAI_API_KEY')
      expect(workerEnv).not.toHaveProperty('OPENAI_BASE_URL')
      expect(workerEnv).not.toHaveProperty('OPENAI_MODEL')
    } finally {
      if (originalApiKey === undefined) delete process.env.OPENAI_API_KEY
      else process.env.OPENAI_API_KEY = originalApiKey
      if (originalBaseUrl === undefined) delete process.env.OPENAI_BASE_URL
      else process.env.OPENAI_BASE_URL = originalBaseUrl
      if (originalModel === undefined) delete process.env.OPENAI_MODEL
      else process.env.OPENAI_MODEL = originalModel
      if (originalToolSecret === undefined) delete process.env.MCP_TOOL_SECRET
      else process.env.MCP_TOOL_SECRET = originalToolSecret
    }
  })
})
