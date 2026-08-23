import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { WorkerStartConfig } from '../../../src/runtime/worker/worker-protocol'

const {
  mockBuildProvider,
  mockCleanupConfig,
  mockCreateConfig,
  mockCreateServer,
  mockCurrentProject,
  mockCreateSession,
  mockGetSession,
  mockSessionHistory,
  mockGetAgentName,
  mockCreateClient,
  mockSession,
  mockResolveExternalProduct,
} = vi.hoisted(() => ({
  mockBuildProvider: vi.fn(),
  mockCleanupConfig: vi.fn(),
  mockCreateConfig: vi.fn(),
  mockCreateServer: vi.fn(),
  mockCurrentProject: vi.fn(),
  mockCreateSession: vi.fn(),
  mockGetSession: vi.fn(),
  mockSessionHistory: vi.fn(),
  mockGetAgentName: vi.fn(() => 'beecodeai-provider-a'),
  mockCreateClient: vi.fn(),
  mockSession: vi.fn(),
  mockResolveExternalProduct: vi.fn(),
}))

vi.mock('../../../src/services/opencode-server.js', () => ({
  buildOpencodeProviderFromEnv: (...args: unknown[]) => mockBuildProvider(...args),
  cleanupV2ConfigDir: (...args: unknown[]) => mockCleanupConfig(...args),
  createPerSessionServer: (...args: unknown[]) => mockCreateServer(...args),
  createV2ConfigDir: (...args: unknown[]) => mockCreateConfig(...args),
  getV2AgentName: (...args: unknown[]) => mockGetAgentName(...args),
}))

vi.mock('../../../src/runtime/external-product.js', () => ({
  resolveExternalProduct: (...args: unknown[]) => mockResolveExternalProduct(...args),
}))

vi.mock('../../../src/services/model-utils.js', () => ({
  resolveProviderModelInfo: vi.fn(() => ({ modelID: 'model-a', format: 'openai' })),
}))

vi.mock('@opencode-ai/sdk/v2/client', () => ({
  createOpencodeClient: (...args: unknown[]) => mockCreateClient(...args),
}))

vi.mock('../../../src/runtime/opencode/OpenCodeRuntimeSession.js', () => ({
  OpenCodeRuntimeSession: mockSession,
}))

import { createOpenCodeWorkerSession } from '../../../src/runtime/opencode/worker-adapter'

const workdir = process.cwd()
const config: WorkerStartConfig = {
  runtimeType: 'opencode',
  sessionId: 585616,
  taskId: 1019,
  agentId: 529838,
  workdir,
  messageStorePath: '/messages/a.sqlite',
  wrappersDir: '/session/wrappers',
  opencodeConfigDir: '/configs/daemon-session',
  runtimeEnv: {},
  modelProviderId: 'provider-a',
  providerEnv: {
    OPENAI_API_KEY: 'key-a',
    OPENAI_BASE_URL: 'https://provider-a.example/v1',
    OPENAI_MODEL: 'model-a',
  },
  systemPrompt: 'system-a',
}

describe('createOpenCodeWorkerSession', () => {
  const closeServer = vi.fn()

  beforeEach(() => {
    vi.clearAllMocks()
    mockBuildProvider.mockReturnValue({ providerId: 480203, modelID: 'model-a' })
    mockCreateConfig.mockReturnValue('/configs/daemon-session')
    mockResolveExternalProduct.mockResolvedValue({
      executable: '/home/user/.local/bin/opencode',
      version: 'opencode 1.0.0',
    })
    mockCreateServer.mockResolvedValue({ url: 'http://127.0.0.1:9999', close: closeServer })
    mockCreateClient.mockReturnValue({
      project: { current: mockCurrentProject },
      v2: {
        session: { create: mockCreateSession, get: mockGetSession, history: mockSessionHistory },
      },
    })
    mockCurrentProject.mockResolvedValue({
      data: { id: 'remote-project', worktree: workdir, vcs: 'git' },
    })
    mockCreateSession.mockResolvedValue({ data: { data: { id: 'ses-new' } } })
    mockGetSession.mockResolvedValue({ data: { data: { id: 'ses-old' } } })
    mockSessionHistory.mockResolvedValue({ data: { data: [], hasMore: false } })
    mockSession.mockImplementation(
      class {
        readonly runtimeSessionId: string
        constructor(init: { opencodeSessionId: string }) {
          this.runtimeSessionId = init.opencodeSessionId
        }
      },
    )
  })

  it('fails before startup when bootstrap modelProviderId is missing', async () => {
    await expect(
      createOpenCodeWorkerSession({ ...config, modelProviderId: undefined }),
    ).rejects.toThrow('OpenCode Worker start config is missing modelProviderId')
    expect(mockCreateServer).not.toHaveBeenCalled()
  })

  it('creates all V2 ownership only in the Worker after start', async () => {
    const session = await createOpenCodeWorkerSession(config)

    expect(mockCreateConfig).toHaveBeenCalledWith(
      '/configs/daemon-session',
      [expect.objectContaining({ providerId: 480203 })],
      'system-a',
    )
    expect(mockCreateServer).toHaveBeenCalledWith(
      'opencode',
      [expect.objectContaining({ providerId: 480203 })],
      expect.objectContaining({
        v2ConfigDir: '/configs/daemon-session',
        executable: '/home/user/.local/bin/opencode',
      }),
    )
    expect(mockCreateClient).toHaveBeenCalledWith({
      baseUrl: 'http://127.0.0.1:9999',
      directory: workdir,
    })
    expect(mockCreateSession).toHaveBeenCalledWith(
      {
        agent: 'beecodeai-provider-a',
        model: { id: 'model-a', providerID: 'provider-a' },
        location: { directory: workdir },
      },
      { throwOnError: true },
    )
    expect(session.runtimeSessionId).toBe('ses-new')
  })

  it('uses the V2 session returned by its public get path without re-creating an existing session', async () => {
    const session = await createOpenCodeWorkerSession({ ...config, runtimeSessionId: 'ses-old' })

    expect(mockGetSession).toHaveBeenCalledWith({ sessionID: 'ses-old' }, { throwOnError: true })
    expect(mockCreateSession).not.toHaveBeenCalled()
    expect(session.runtimeSessionId).toBe('ses-old')
  })

  it('starts resumed event streaming after the existing durable history', async () => {
    mockSessionHistory
      .mockResolvedValueOnce({
        data: {
          data: [{ durable: { seq: 100 } }, { durable: { seq: 101 } }],
          hasMore: true,
        },
      })
      .mockResolvedValueOnce({
        data: { data: [{ durable: { seq: 102 } }], hasMore: false },
      })

    await createOpenCodeWorkerSession({ ...config, runtimeSessionId: 'ses-old' })

    expect(mockSessionHistory).toHaveBeenNthCalledWith(
      1,
      { sessionID: 'ses-old', limit: 100 },
      { throwOnError: true },
    )
    expect(mockSessionHistory).toHaveBeenNthCalledWith(
      2,
      { sessionID: 'ses-old', limit: 100, after: 101 },
      { throwOnError: true },
    )
    expect(mockSession).toHaveBeenCalledWith(
      expect.objectContaining({ opencodeSessionId: 'ses-old', eventsAfter: '102' }),
    )
  })

  it.each([
    ['global project', { id: 'global', worktree: '/', vcs: undefined }],
    ['non-Git project', { id: 'project-a', worktree: workdir, vcs: undefined }],
    ['unrelated worktree', { id: 'project-a', worktree: '/outside', vcs: 'git' }],
  ])(
    'rejects %s before opening an OpenCode session and cleans startup state',
    async (_label, project) => {
      mockCurrentProject.mockResolvedValueOnce({ data: project })

      await expect(createOpenCodeWorkerSession(config)).rejects.toThrow(
        'OpenCode project isolation is unavailable',
      )
      expect(mockCreateSession).not.toHaveBeenCalled()
      expect(mockGetSession).not.toHaveBeenCalled()
      expect(closeServer).toHaveBeenCalledOnce()
      expect(mockCleanupConfig).toHaveBeenCalledWith('/configs/daemon-session')
    },
  )

  it('preserves a project/current failure and cleans startup state', async () => {
    const failure = new Error('project/current unavailable')
    mockCurrentProject.mockRejectedValueOnce(failure)

    await expect(createOpenCodeWorkerSession(config)).rejects.toBe(failure)
    expect(mockCreateSession).not.toHaveBeenCalled()
    expect(mockGetSession).not.toHaveBeenCalled()
    expect(closeServer).toHaveBeenCalledOnce()
    expect(mockCleanupConfig).toHaveBeenCalledWith('/configs/daemon-session')
  })

  it('maps only an explicit V2 SessionNotFoundError to resume-invalid and releases Worker resources', async () => {
    mockGetSession.mockRejectedValueOnce(
      new Error('session missing', {
        cause: { status: 404, body: { _tag: 'SessionNotFoundError' } },
      }),
    )

    await expect(
      createOpenCodeWorkerSession({ ...config, runtimeSessionId: 'ses-missing' }),
    ).rejects.toMatchObject({
      name: 'RuntimeWorkerResumeInvalidError',
      reason: 'not_found',
    })
    expect(mockCreateSession).not.toHaveBeenCalled()
    expect(closeServer).toHaveBeenCalledOnce()
    expect(mockCleanupConfig).toHaveBeenCalledWith('/configs/daemon-session')
  })

  it('propagates authentication and unknown resume failures without creating a replacement', async () => {
    const fatal = new Error('unauthorized', {
      cause: { status: 401, body: { _tag: 'UnauthorizedError' } },
    })
    mockGetSession.mockRejectedValueOnce(fatal)

    await expect(
      createOpenCodeWorkerSession({ ...config, runtimeSessionId: 'ses-old' }),
    ).rejects.toBe(fatal)
    expect(mockCreateSession).not.toHaveBeenCalled()
  })

  it('propagates a create authentication failure without replacing the session', async () => {
    const fatal = new Error('unauthorized', {
      cause: { status: 401, body: { _tag: 'UnauthorizedError' } },
    })
    mockCreateSession.mockRejectedValueOnce(fatal)

    await expect(createOpenCodeWorkerSession(config)).rejects.toBe(fatal)
    expect(closeServer).toHaveBeenCalledOnce()
    expect(mockCleanupConfig).toHaveBeenCalledWith('/configs/daemon-session')
  })

  it('does not treat a non-session 404 body as an abandoned OpenCode history', async () => {
    const fatal = new Error('other missing resource', {
      cause: { status: 404, body: { _tag: 'MessageNotFoundError' } },
    })
    mockGetSession.mockRejectedValueOnce(fatal)

    await expect(
      createOpenCodeWorkerSession({ ...config, runtimeSessionId: 'ses-old' }),
    ).rejects.toBe(fatal)
    expect(mockCreateSession).not.toHaveBeenCalled()
  })

  it('preserves the startup failure when server or config cleanup also fails', async () => {
    const primary = new Error('provider rejected')
    const closeFailure = new Error('server close failed')
    const configFailure = new Error('config cleanup failed')
    mockGetSession.mockRejectedValueOnce(primary)
    closeServer.mockImplementationOnce(() => {
      throw closeFailure
    })
    mockCleanupConfig.mockImplementationOnce(() => {
      throw configFailure
    })

    await expect(
      createOpenCodeWorkerSession({ ...config, runtimeSessionId: 'ses-old' }),
    ).rejects.toSatisfy(
      (error: unknown) =>
        error instanceof AggregateError &&
        error.errors.includes(primary) &&
        error.errors.includes(closeFailure) &&
        error.errors.includes(configFailure),
    )
  })

  it('cleans a partially created config directory when config creation fails', async () => {
    const fatal = new Error('config write failed')
    mockCreateConfig.mockImplementationOnce(() => {
      throw fatal
    })

    await expect(createOpenCodeWorkerSession(config)).rejects.toBe(fatal)
    expect(mockCreateServer).not.toHaveBeenCalled()
    expect(mockCleanupConfig).toHaveBeenCalledWith('/configs/daemon-session')
  })
})
