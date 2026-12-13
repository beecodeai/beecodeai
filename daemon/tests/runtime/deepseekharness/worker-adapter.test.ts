import { EventEmitter } from 'node:events'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { resolveSessionStartupProduct } from '../../../src/runtime/external-product'
import type { ResolvedWorkerConfig } from '../../../src/runtime/worker/worker-protocol'

const { createConnection, resolveProduct, terminate } = vi.hoisted(() => ({
  createConnection: vi.fn(),
  resolveProduct: vi.fn(),
  terminate: vi.fn(),
}))

vi.mock('../../../src/runtime/deepseekharness/client-connection.js', () => ({
  createDeepSeekHarnessConnection: (...args: unknown[]) => createConnection(...args),
}))
vi.mock('../../../src/runtime/deepseekharness/version.js', () => ({
  resolveDeepSeekHarnessProduct: (...args: unknown[]) => resolveProduct(...args),
}))
vi.mock('../../../src/runtime/deepseekharness/process-cleanup.js', async (importOriginal) => ({
  ...(await importOriginal()),
  terminateDeepSeekHarnessProcess: (...args: unknown[]) => terminate(...args),
}))

import { DeepSeekHarnessRpcError } from '../../../src/runtime/deepseekharness/rpc'
import {
  classifyDeepSeekHarnessResumeFailure,
  createDeepSeekHarnessWorkerSession,
} from '../../../src/runtime/deepseekharness/worker-adapter'

function makeConfig(overrides: Partial<ResolvedWorkerConfig> = {}): ResolvedWorkerConfig {
  return {
    runtimeType: 'deepseekharness',
    sessionId: 43174,
    taskId: 43174,
    agentId: 53,
    workerInstanceId: 'worker-a',
    serverUrl: 'https://server.example',
    daemonUrl: 'http://127.0.0.1:9628',
    cliBinDir: '/bin',
    wrappersDir: '/wrappers',
    workdir: '/work',
    messageStorePath: '/messages.sqlite',
    providerEnv: {
      OPENAI_API_KEY: 'secret-canary',
      OPENAI_BASE_URL: 'https://provider.example/v1',
      OPENAI_MODEL: 'model-a',
    },
    modelApi: 'openai.chat',
    deepseekHarnessDir: '/private/dsh',
    deepseekHarnessPatch: '/private/dsh/launch.yml',
    runtimeEnv: { HOME: '/home/user', PATH: '/usr/bin' },
    ...overrides,
  }
}

function makeConnection() {
  const proc = new EventEmitter()
  const request = vi.fn().mockResolvedValue({})
  return {
    proc,
    client: { request, onNotification: vi.fn(), onClose: vi.fn() },
  }
}

describe('DeepSeek Harness Worker adapter', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    resolveProduct.mockResolvedValue({
      kind: 'npm',
      executable: '/usr/bin/dsh',
      nodeExecutable: '/usr/bin/node',
      version: '0.1.5-rc.1',
    })
    createConnection.mockResolvedValue(makeConnection())
    terminate.mockResolvedValue(undefined)
  })

  it('creates a new native session through the plugin surface', async () => {
    const connection = makeConnection()
    createConnection.mockResolvedValue(connection)

    const session = await createDeepSeekHarnessWorkerSession(makeConfig())

    expect(resolveProduct).toHaveBeenCalledWith({}, resolveSessionStartupProduct)
    expect(createConnection).toHaveBeenCalledWith(
      expect.objectContaining({
        env: { HOME: '/home/user', PATH: '/usr/bin' },
        workdir: '/work',
        product: {
          kind: 'npm',
          executable: '/usr/bin/dsh',
          nodeExecutable: '/usr/bin/node',
          version: '0.1.5-rc.1',
        },
        patchPath: '/private/dsh/launch.yml',
        apiKey: 'secret-canary',
        initialize: { provider: 'beecodeai-runtime', model: 'model-a', cwd: '/work' },
      }),
    )
    expect(connection.client.request).toHaveBeenCalledWith('session/create', {
      sessionId: expect.any(String),
    })
    expect(session.runtimeSessionId).toEqual(expect.any(String))
  })

  it('resumes the exact native session without falling back to create', async () => {
    const connection = makeConnection()
    createConnection.mockResolvedValue(connection)

    const session = await createDeepSeekHarnessWorkerSession(
      makeConfig({ runtimeSessionId: 'native-existing' }),
    )

    expect(session.runtimeSessionId).toBe('native-existing')
    expect(connection.client.request).toHaveBeenCalledWith('session/resume', {
      sessionId: 'native-existing',
    })
    expect(connection.client.request).not.toHaveBeenCalledWith('session/create', expect.anything())
  })

  it.each([
    [-32011, 'not_found'],
    [-32012, 'corrupt'],
    [-32013, 'incompatible'],
  ] as const)('classifies resume code %s as %s', (code, reason) => {
    expect(
      classifyDeepSeekHarnessResumeFailure(new DeepSeekHarnessRpcError(code, 'resume failed')),
    ).toBe(reason)
  })

  it.each([
    ['Session not found: abc', 'not_found'],
    ['Invalid params: session is not resumable: 20991231_1234', 'not_found'],
    ['invalid log data is corrupt', 'corrupt'],
    ['unsupported version is incompatible', 'incompatible'],
  ] as const)('classifies message %s as %s', (message, reason) => {
    expect(classifyDeepSeekHarnessResumeFailure({ message })).toBe(reason)
  })

  it('keeps a cwd mismatch fatal instead of classifying it as not_found', () => {
    expect(
      classifyDeepSeekHarnessResumeFailure({
        message: 'Invalid params: session cwd does not match: /other',
      }),
    ).toBeUndefined()
  })

  it('keeps unknown resume failures fatal and cleans the process', async () => {
    const connection = makeConnection()
    connection.client.request.mockRejectedValue(new Error('transport failed'))
    createConnection.mockResolvedValue(connection)

    await expect(
      createDeepSeekHarnessWorkerSession(makeConfig({ runtimeSessionId: 'native-existing' })),
    ).rejects.toThrow('transport failed')
    expect(connection.client.request).not.toHaveBeenCalledWith('session/create', expect.anything())
    expect(terminate).toHaveBeenCalledWith(connection.proc)
  })
})
