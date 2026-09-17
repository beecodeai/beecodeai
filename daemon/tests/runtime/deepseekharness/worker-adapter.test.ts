import { EventEmitter } from 'node:events'
import { beforeEach, describe, expect, it, vi } from 'vitest'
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
  const conn = {
    newSession: vi.fn().mockResolvedValue({ sessionId: 'native-new' }),
    resumeSession: vi.fn().mockResolvedValue(undefined),
    prompt: vi.fn(),
    cancel: vi.fn(),
    closeSession: vi.fn(),
    signal: new AbortController().signal,
  }
  return { conn, proc, onUpdate: vi.fn(), takePermissionFailure: vi.fn() }
}

describe('DeepSeek Harness Worker adapter', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    resolveProduct.mockResolvedValue({
      executable: '/usr/bin/dsh',
      nodeExecutable: '/usr/bin/node',
      version: '0.1.2-rc.1',
    })
    createConnection.mockResolvedValue(makeConnection())
    terminate.mockResolvedValue(undefined)
  })

  it('creates a new native session and passes only the key through connection options', async () => {
    const session = await createDeepSeekHarnessWorkerSession(makeConfig())

    expect(session.runtimeSessionId).toBe('native-new')
    expect(createConnection).toHaveBeenCalledWith({
      env: { HOME: '/home/user', PATH: '/usr/bin' },
      workdir: '/work',
      executable: '/usr/bin/dsh',
      nodeExecutable: '/usr/bin/node',
      patchPath: '/private/dsh/launch.yml',
      apiKey: 'secret-canary',
    })
  })

  it('passes the resolved Windows Node executable with the npm DSH shim', async () => {
    resolveProduct.mockResolvedValue({
      executable: 'C:\\Users\\tester\\AppData\\Roaming\\npm\\dsh.cmd',
      nodeExecutable: 'C:\\Program Files\\nodejs\\node.exe',
      version: '0.1.2-rc.1',
    })

    await createDeepSeekHarnessWorkerSession(makeConfig())

    expect(createConnection).toHaveBeenCalledWith(
      expect.objectContaining({
        executable: 'C:\\Users\\tester\\AppData\\Roaming\\npm\\dsh.cmd',
        nodeExecutable: 'C:\\Program Files\\nodejs\\node.exe',
      }),
    )
  })

  it('resumes the exact native session without falling back to create', async () => {
    const connection = makeConnection()
    createConnection.mockResolvedValue(connection)

    const session = await createDeepSeekHarnessWorkerSession(
      makeConfig({ runtimeSessionId: 'native-existing' }),
    )

    expect(session.runtimeSessionId).toBe('native-existing')
    expect(connection.conn.resumeSession).toHaveBeenCalledWith({
      sessionId: 'native-existing',
      cwd: '/work',
      mcpServers: [],
    })
    expect(connection.conn.newSession).not.toHaveBeenCalled()
  })

  it.each([
    ['Session not found: abc', 'not_found'],
    ['Invalid params: session is not resumable: 20991231_1234', 'not_found'],
    ['invalid log data is corrupt', 'corrupt'],
    ['unsupported version is incompatible', 'incompatible'],
  ] as const)('classifies %s as %s', (message, reason) => {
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
    connection.conn.resumeSession.mockRejectedValue(new Error('transport failed'))
    createConnection.mockResolvedValue(connection)

    await expect(
      createDeepSeekHarnessWorkerSession(makeConfig({ runtimeSessionId: 'native-existing' })),
    ).rejects.toThrow('transport failed')
    expect(connection.conn.newSession).not.toHaveBeenCalled()
    expect(terminate).toHaveBeenCalledWith(connection.proc)
  })
})
