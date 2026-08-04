import { beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  request: vi.fn(),
  register: vi.fn(),
  unregister: vi.fn(),
  spawn: vi.fn(() => ({})),
  supervisorOptions: undefined as unknown,
}))

vi.mock('node:child_process', async (importOriginal) => ({
  ...(await importOriginal<typeof import('node:child_process')>()),
  spawn: mocks.spawn,
}))
vi.mock('../../../src/services/task-paths.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../src/services/task-paths.js')>()),
  taskSessionsDir: () => '/sessions/task-a',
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

const providerKeys = [
  'CODEBUDDY_API_KEY',
  'CODEBUDDY_BASE_URL',
  'CODEBUDDY_MODEL',
  'OPENAI_API_KEY',
  'OPENAI_BASE_URL',
  'OPENAI_MODEL',
] as const
const toolEnv = {
  MCP_SERVER_API_KEY: 'mcp-tool-key',
  INTERNAL_TOOL_ENDPOINT: 'http://tool.internal',
  CUSTOM_MODEL_CONFIG: 'tool-model-config',
  CODEBUDDY_INTERNET_ENVIRONMENT: 'intranet',
} as const

describe('createRuntimeWorkerSession CodeBuddy environment isolation', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    setRuntimeWorkerDaemonBaseUrl('http://127.0.0.1:3000')
    mocks.request.mockResolvedValue({ status: 'started', runtimeSessionId: 'codebuddy-native' })
  })

  it('keeps host provider values out of the CodeBuddy Worker while preserving the private start payload', async () => {
    const original = new Map(
      [...providerKeys, ...Object.keys(toolEnv)].map((key) => [key, process.env[key]]),
    )
    Object.assign(process.env, {
      CODEBUDDY_API_KEY: 'daemon-codebuddy-key',
      CODEBUDDY_BASE_URL: 'https://daemon-codebuddy.test/v1',
      CODEBUDDY_MODEL: 'daemon-codebuddy-model',
      OPENAI_API_KEY: 'daemon-openai-key',
      OPENAI_BASE_URL: 'https://daemon-openai.test/v1',
      OPENAI_MODEL: 'daemon-openai-model',
      ...toolEnv,
    })
    try {
      await createRuntimeWorkerSession({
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
          CODEBUDDY_API_KEY: 'session-key',
          CODEBUDDY_BASE_URL: 'https://session-provider.test/v1',
          CODEBUDDY_MODEL: 'session-model',
        },
        runtimeSessionId: undefined,
        runtimeType: 'codebuddy',
      })

      const startConfig = mocks.request.mock.calls[0][1] as {
        runtimeEnv: Record<string, string>
        providerEnv: Record<string, string>
      }
      expect(startConfig.providerEnv).toEqual({
        CODEBUDDY_API_KEY: 'session-key',
        CODEBUDDY_BASE_URL: 'https://session-provider.test/v1',
        CODEBUDDY_MODEL: 'session-model',
      })
      expect(startConfig.runtimeEnv).toMatchObject({
        BEECODEAI_AGENT_ID: 'agent-a',
        BEECODEAI_TASK_ID: 'task-a',
        PATH: expect.any(String),
        ...toolEnv,
      })
      for (const key of providerKeys) expect(startConfig.runtimeEnv).not.toHaveProperty(key)

      const supervisorOptions = mocks.supervisorOptions as { spawn(): unknown }
      supervisorOptions.spawn()
      const workerEnv = mocks.spawn.mock.calls[0][2].env as Record<string, string>
      expect(workerEnv).toMatchObject({
        BEECODEAI_AGENT_ID: 'agent-a',
        BEECODEAI_TASK_ID: 'task-a',
        PATH: expect.any(String),
        ...toolEnv,
      })
      for (const key of providerKeys) expect(workerEnv).not.toHaveProperty(key)
    } finally {
      for (const [key, value] of original) {
        if (value === undefined) delete process.env[key]
        else process.env[key] = value
      }
    }
  })
})
