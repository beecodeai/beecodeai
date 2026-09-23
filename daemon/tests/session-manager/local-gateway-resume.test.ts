import { describe, expect, it, vi } from 'vitest'
import { ensureActiveLocalModelGateway } from '../../src/local-model-gateway/service'
import { openManagedRuntime } from '../../src/session-manager/managed-runtime-adapter'

vi.mock('../../src/local-model-gateway/service', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/local-model-gateway/service')>()
  return { ...actual, ensureActiveLocalModelGateway: vi.fn() }
})
vi.mock('../../src/services/login-shell', () => ({
  getAgentWorkdirLoginEnvironment: vi.fn(async () => ({})),
}))

function registry() {
  return {
    registerPlaceholder: vi.fn(),
    attachTurnQueue: vi.fn(),
    openWorkerSession: vi.fn(),
    discardOpeningSession: vi.fn(),
    close: vi.fn(async () => undefined),
    get: vi.fn(() => ({ status: 'idle' })),
  }
}

function materialization(localGatewayEnabled: boolean) {
  return {
    context: {
      agent: {
        id: 603396,
        name: 'Agent',
        description: '',
        runtimeType: 'claude',
        providerId: 462068,
      },
      repo: {
        id: 44,
        repoType: 'git',
        gitUrl: 'git@example/repo.git',
        branch: 'main',
        description: null,
        subdirectory: null,
        localPath: null,
      },
      agentMemory: '',
      memories: [],
      task: { id: 1013 },
      session: {},
    },
    credentials: [],
    provider: {
      providerId: 462068,
      apiKey: 'key',
      baseUrl: 'https://provider.test',
      modelId: null,
      modelApi: 'anthropic.messages',
      reasoningEffort: null,
      ...(localGatewayEnabled ? { localGatewayEnabled: true } : {}),
    },
  }
}

function open(sessionId: number, localGatewayEnabled: boolean) {
  const worker = {
    handle: { runtimeSessionId: 'runtime-1' },
    messageStorePath: '/tmp/store',
    activate: vi.fn(async () => undefined),
    abort: vi.fn(async () => undefined),
    warnings: [],
  }
  return openManagedRuntime({
    registry: registry() as never,
    createWorker: vi.fn(async () => worker as never),
    createScope: vi.fn(async () => ({}) as never),
    unregisterScope: vi.fn(),
    bindSessionCheckpoint: vi.fn(),
    startEventDriver: vi.fn(),
    request: { sessionId, taskId: 1013, agentId: 603396 },
    materialization: materialization(localGatewayEnabled) as never,
    workdir: '/tmp/workdir',
    runtimeSessionId: 'runtime-1',
    signal: new AbortController().signal,
  })
}

describe('local gateway materialization (resume re-registration)', () => {
  it('registers on every materialization, including a resumed session', async () => {
    const registerSession = vi.fn(() => ({
      token: 'tok',
      rewrittenBaseUrl: 'http://127.0.0.1:9/tok',
    }))
    vi.mocked(ensureActiveLocalModelGateway).mockResolvedValue({
      isRunning: () => true,
      registerSession,
    } as never)
    vi.mocked(ensureActiveLocalModelGateway).mockClear()
    await open(1, true)
    await open(1, true) // resume: materialization runs again
    expect(ensureActiveLocalModelGateway).toHaveBeenCalledTimes(2)
    expect(registerSession).toHaveBeenCalledTimes(2)
    expect(registerSession).toHaveBeenCalledWith(
      expect.objectContaining({
        sessionId: 1,
        taskId: 1013,
        agentId: 603396,
        targetBaseUrl: 'https://provider.test',
      }),
    )
  })

  it('does not start or register the gateway when the provider flag is off', async () => {
    vi.mocked(ensureActiveLocalModelGateway).mockClear()
    await open(2, false)
    expect(ensureActiveLocalModelGateway).not.toHaveBeenCalled()
  })
})
