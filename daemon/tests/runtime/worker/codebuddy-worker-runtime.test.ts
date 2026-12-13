import { beforeEach, describe, expect, it, vi } from 'vitest'
import { resolveSessionStartupProduct } from '../../../src/runtime/external-product'

const mocks = vi.hoisted(() => ({
  request: vi.fn(),
  register: vi.fn(),
  unregister: vi.fn(),
  spawn: vi.fn(() => ({ pid: 12345, kill: vi.fn(() => true) })),
  resolveCodeBuddyIdentity: vi.fn(),
  loginEnvironment: {
    PATH: '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin',
  },
  supervisorOptions: undefined as unknown,
}))

vi.mock('node:child_process', async (importOriginal) => ({
  ...(await importOriginal<typeof import('node:child_process')>()),
  spawn: mocks.spawn,
}))
vi.mock('../../../src/services/real-bin.js', () => ({ renderGuardWrappers: vi.fn() }))
vi.mock('../../../src/services/self-invocation', () => ({
  resolveSelfInvocation: () => ({ executable: process.execPath, argsPrefix: [] }),
}))
vi.mock('../../../src/runtime/codebuddy/context', () => ({
  resolveCodeBuddyIdentity: mocks.resolveCodeBuddyIdentity,
}))
vi.mock('../../../src/services/login-shell', () => ({
  getAgentWorkdirLoginEnvironment: vi.fn(async () => mocks.loginEnvironment),
}))
vi.mock('../../../src/services/task-paths.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../src/services/task-paths.js')>()),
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
    constructor(options: unknown) {
      mocks.supervisorOptions = options
    }
    async start(): Promise<unknown> {
      return {
        port: 4321,
        result: {
          status: 'started',
          sessionId: 585616,
          runtimeSessionId: 'codebuddy-native',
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
    mocks.request.mockResolvedValue(null)
    mocks.resolveCodeBuddyIdentity.mockResolvedValue({
      executable: '/managed/bin/codebuddy',
      environment: {
        PATH: '/computer/bin',
        HOME: '/computer/home',
        CODEBUDDY_CONFIG_DIR: '/computer/codebuddy',
      },
      identityEnvironment: {
        HOME: '/computer/home',
        CODEBUDDY_CONFIG_DIR: '/computer/codebuddy',
      },
    })
  })

  it('starts every Worker directly under worker-gate without daemon runtimeEnv', async () => {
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
          CODEBUDDY_API_KEY: 'session-key',
          CODEBUDDY_BASE_URL: 'https://session-provider.test/v1',
          CODEBUDDY_MODEL: 'session-model',
        },
        runtimeSessionId: undefined,
        runtimeType: 'codebuddy',
      })

      const startConfig = (mocks.supervisorOptions as { startConfig: unknown }).startConfig as {
        runtimeEnv?: Record<string, string>
        runtimeExecutable?: string
        codebuddyIdentityEnv?: Record<string, string>
        providerEnv: Record<string, string>
      }
      expect(startConfig.providerEnv).toEqual({
        CODEBUDDY_API_KEY: 'session-key',
        CODEBUDDY_BASE_URL: 'https://session-provider.test/v1',
        CODEBUDDY_MODEL: 'session-model',
      })
      expect(startConfig.runtimeEnv).toBeUndefined()
      expect(startConfig.runtimeExecutable).toBe('/managed/bin/codebuddy')
      expect(startConfig.codebuddyIdentityEnv).toEqual({
        HOME: '/computer/home',
        CODEBUDDY_CONFIG_DIR: '/computer/codebuddy',
      })
      expect(mocks.resolveCodeBuddyIdentity).toHaveBeenCalledWith({
        resolveProduct: resolveSessionStartupProduct,
      })

      const supervisorOptions = mocks.supervisorOptions as { spawn(): unknown }
      supervisorOptions.spawn()
      const [executable, argv, spawnOptions] = mocks.spawn.mock.calls[0] as [
        string,
        string[],
        { cwd: string; env: Record<string, string> },
      ]
      const separator = argv.indexOf('--')
      expect(executable).toBe(process.execPath)
      expect(argv.slice(0, 2)).toEqual(['__internal', 'worker-gate'])
      expect(argv.slice(separator + 1)).toEqual([
        process.execPath,
        '__internal',
        'worker',
        '--session-id',
        '585616',
        '--worker-instance-id',
        expect.any(String),
        '--daemon-url',
        'http://127.0.0.1:3000',
      ])
      expect(spawnOptions.cwd).toBe('/workspace/a')
      expect(spawnOptions.env.PATH).toBe(
        '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin',
      )
      expect(spawnOptions.env).not.toHaveProperty('BEECODEAI_AGENT_ID')
      expect(spawnOptions.env).not.toHaveProperty('BEECODEAI_TASK_ID')
      expect(spawnOptions.env.BEECODEAI_ENV).toBe(getEnv())
      expect(spawnOptions.env.BEECODEAI_DIR).toBe(getBeecodeaiDir())
      expect(spawnOptions.env).not.toHaveProperty('BEECODEAI_DB_PATH')
      expect(spawnOptions.env).not.toHaveProperty('BEECODEAI_PORT')
      expect(spawnOptions.env).not.toHaveProperty('PORT')
      expect(spawnOptions.env).not.toHaveProperty('HOST')
      expect(spawnOptions.env).not.toHaveProperty('CODEBUDDY_API_KEY')
      expect(spawnOptions.env).not.toHaveProperty('MCP_SERVER_API_KEY')
    } finally {
      for (const [key, value] of original) {
        if (value === undefined) delete process.env[key]
        else process.env[key] = value
      }
    }
  })

  it('fails before spawning a Worker when CodeBuddy is absent from the computer identity', async () => {
    mocks.resolveCodeBuddyIdentity.mockResolvedValue(undefined)

    await expect(
      createRuntimeWorkerSession({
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
        providerEnv: {},
        runtimeSessionId: undefined,
        runtimeType: 'codebuddy',
      }),
    ).rejects.toThrow(
      'CodeBuddy is unavailable: codebuddy is not installed or could not be started',
    )
    expect(mocks.spawn).not.toHaveBeenCalled()
    expect(mocks.register).not.toHaveBeenCalled()
  })
})
