import { beforeEach, describe, expect, it, vi } from 'vitest'
import { MANAGED_RUNTIME_TYPES } from '../../../src/runtime/managed-runtime-manifest'

const mocks = vi.hoisted(() => ({
  request: vi.fn(),
  register: vi.fn(),
  unregister: vi.fn(),
  spawn: vi.fn(() => ({ pid: 12345, kill: vi.fn(() => true) })),
  resolveExternalProduct: vi.fn(),
  supervisorOptions: undefined as unknown,
}))

vi.mock('node:child_process', async (importOriginal) => ({
  ...(await importOriginal<typeof import('node:child_process')>()),
  spawn: mocks.spawn,
}))
vi.mock('../../../src/services/real-bin.js', () => ({ renderGuardWrappers: vi.fn() }))
vi.mock('../../../src/runtime/external-product', () => ({
  resolveExternalProduct: mocks.resolveExternalProduct,
  resolveSessionStartupProduct: mocks.resolveExternalProduct,
}))
vi.mock('../../../src/services/login-shell', () => ({
  getLoginEnvironment: vi.fn(async () => ({
    PATH: '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin',
    HOME: '/home/tester',
  })),
  getAgentWorkdirLoginEnvironment: vi.fn(async () => ({
    PATH: '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin',
  })),
}))
vi.mock('../../../src/services/task-paths.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../src/services/task-paths.js')>()),
  sessionStorePath: (_taskId, sessionId) => `/session-stores/task-a/${sessionId}.sqlite`,
  taskSessionWrappersDir: () => '/sessions/task-a/wrappers',
}))
vi.mock('../../../src/runtime/deepseekharness/config.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../src/runtime/deepseekharness/config.js')>()),
  materializeDeepSeekHarnessLaunch: vi.fn(async () => ({
    directory: '/sessions/task-a/deepseekharness-worker',
    patchPath: '/sessions/task-a/deepseekharness-worker/launch.yml',
  })),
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
          runtimeSessionId: 'claude-native',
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

describe('createRuntimeWorkerSession Claude configuration', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.supervisorOptions = undefined
    setRuntimeWorkerDaemonBaseUrl('http://127.0.0.1:3000')
    mocks.request.mockResolvedValue(null)
    mocks.resolveExternalProduct.mockResolvedValue({
      executable: '/managed/bin/codebuddy',
      version: '2.137.1',
    })
  })

  it('fails closed for an unknown runtime before creating a supervisor', async () => {
    await expect(
      createRuntimeWorkerSession({
        serverUrl: 'https://server.example.test',
        registry: {} as never,
        scope: { sessionId: 585616 } as never,
        sessionId: 585616,
        taskId: 1019,
        agentId: 529838,
        workdir: '/workspace/a',
        context: undefined,
        providerEnv: {},
        runtimeSessionId: undefined,
        runtimeType: 'future-runtime',
      } as never),
    ).rejects.toThrow(/future-runtime/)

    expect(mocks.supervisorOptions).toBeUndefined()
    expect(mocks.request).not.toHaveBeenCalled()
  })

  it('requires callers to provide a runtime type instead of defaulting to Pi', async () => {
    await expect(
      createRuntimeWorkerSession({
        serverUrl: 'https://server.example.test',
        registry: {} as never,
        scope: { sessionId: 585616 } as never,
        sessionId: 585616,
        taskId: 1019,
        agentId: 529838,
        workdir: '/workspace/a',
        context: undefined,
        providerEnv: {},
        runtimeSessionId: undefined,
      } as never),
    ).rejects.toThrow(/runtimeType/)

    expect(mocks.supervisorOptions).toBeUndefined()
    expect(mocks.request).not.toHaveBeenCalled()
  })

  it.each(MANAGED_RUNTIME_TYPES)(
    'builds an explicit %s start config from the exhaustive definition map',
    async (runtimeType) => {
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
          ANTHROPIC_AUTH_TOKEN: 'anthropic-key',
          ANTHROPIC_BASE_URL: 'https://anthropic.test',
          ANTHROPIC_MODEL: 'claude-test',
          OPENAI_API_KEY: 'openai-key',
          OPENAI_BASE_URL: 'https://openai.test',
          OPENAI_MODEL: 'openai-test',
        },
        runtimeSessionId: undefined,
        runtimeType,
        ...(runtimeType === 'deepseekharness' ? { modelApi: 'openai.chat' as const } : {}),
      })

      expect((mocks.supervisorOptions as { startConfig: unknown }).startConfig).toEqual(
        expect.objectContaining({ runtimeType }),
      )
    },
  )

  it('routes Claude through a session-private Worker start payload and environment', async () => {
    const originalAgentId = process.env.BEECODEAI_AGENT_ID
    const originalTaskId = process.env.BEECODEAI_TASK_ID
    const originalToken = process.env.ANTHROPIC_AUTH_TOKEN
    const originalOauthToken = process.env.CLAUDE_CODE_OAUTH_TOKEN
    const originalToolSecret = process.env.MCP_TOOL_SECRET
    process.env.BEECODEAI_AGENT_ID = 'outer-agent'
    process.env.BEECODEAI_TASK_ID = 'outer-task'
    process.env.ANTHROPIC_AUTH_TOKEN = 'outer-provider-token'
    process.env.CLAUDE_CODE_OAUTH_TOKEN = 'outer-oauth-token'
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
          ANTHROPIC_BASE_URL: 'https://provider-a.test',
          ANTHROPIC_AUTH_TOKEN: 'session-provider-token',
          ANTHROPIC_MODEL: 'claude-a',
        },
        runtimeSessionId: 'runtime-old',
        runtimeType: 'claude',
      })

      const startConfig = (mocks.supervisorOptions as { startConfig: unknown }).startConfig as {
        runtimeType: string
        runtimeSessionId: string
        runtimeEnv?: Record<string, string>
        providerEnv: Record<string, string>
      }
      expect(startConfig).toMatchObject({
        runtimeType: 'claude',
        runtimeSessionId: 'runtime-old',
        providerEnv: {
          ANTHROPIC_BASE_URL: 'https://provider-a.test',
          ANTHROPIC_AUTH_TOKEN: 'session-provider-token',
          ANTHROPIC_MODEL: 'claude-a',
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
      expect(workerEnv).not.toHaveProperty('ANTHROPIC_AUTH_TOKEN')
      expect(workerEnv).not.toHaveProperty('CLAUDE_CODE_OAUTH_TOKEN')
      expect(workerEnv).not.toHaveProperty('MCP_TOOL_SECRET')
    } finally {
      if (originalAgentId === undefined) delete process.env.BEECODEAI_AGENT_ID
      else process.env.BEECODEAI_AGENT_ID = originalAgentId
      if (originalTaskId === undefined) delete process.env.BEECODEAI_TASK_ID
      else process.env.BEECODEAI_TASK_ID = originalTaskId
      if (originalToken === undefined) delete process.env.ANTHROPIC_AUTH_TOKEN
      else process.env.ANTHROPIC_AUTH_TOKEN = originalToken
      if (originalOauthToken === undefined) delete process.env.CLAUDE_CODE_OAUTH_TOKEN
      else process.env.CLAUDE_CODE_OAUTH_TOKEN = originalOauthToken
      if (originalToolSecret === undefined) delete process.env.MCP_TOOL_SECRET
      else process.env.MCP_TOOL_SECRET = originalToolSecret
    }
  })
})
