import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { WorkerStartConfig } from '../../../src/runtime/worker/worker-protocol'

const {
  mockBuildProvider,
  mockCreateServer,
  mockCreateSession,
  mockGetSession,
  mockCreateClient,
  mockRuntimeSession,
  mockResolveExternalProduct,
  mockResolveProviderModelInfo,
  mockReady,
} = vi.hoisted(() => ({
  mockBuildProvider: vi.fn(),
  mockCreateServer: vi.fn(),
  mockCreateSession: vi.fn(),
  mockGetSession: vi.fn(),
  mockCreateClient: vi.fn(),
  mockRuntimeSession: vi.fn(),
  mockResolveExternalProduct: vi.fn(),
  mockResolveProviderModelInfo: vi.fn(),
  mockReady: vi.fn(),
}))

vi.mock('../../../src/services/opencode-server.js', () => ({
  buildOpencodeProviderFromEnv: (...args: unknown[]) => mockBuildProvider(...args),
  createPerSessionServer: (...args: unknown[]) => mockCreateServer(...args),
}))

vi.mock('../../../src/runtime/external-product.js', () => ({
  resolveSessionStartupProduct: (...args: unknown[]) => mockResolveExternalProduct(...args),
}))

vi.mock('../../../src/services/model-utils.js', () => ({
  resolveProviderModelInfo: (...args: unknown[]) => mockResolveProviderModelInfo(...args),
}))

vi.mock('@opencode-ai/sdk', () => ({
  createOpencodeClient: (...args: unknown[]) => mockCreateClient(...args),
}))

vi.mock('../../../src/runtime/opencode/OpenCodeRuntimeSession.js', () => ({
  OpenCodeRuntimeSession: mockRuntimeSession,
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
    mockBuildProvider.mockReturnValue({
      providerId: 480203,
      providerKey: 'provider-a',
      modelID: 'model-a',
    })
    mockResolveExternalProduct.mockResolvedValue({
      executable: '/home/user/.local/bin/opencode',
      version: 'opencode 1.18.23',
    })
    mockCreateServer.mockResolvedValue({ url: 'http://127.0.0.1:9999', close: closeServer })
    mockCreateClient.mockReturnValue({
      session: { create: mockCreateSession, get: mockGetSession },
    })
    mockCreateSession.mockResolvedValue({ data: { id: 'ses-new' } })
    mockGetSession.mockResolvedValue({ data: { id: 'ses-old' } })
    mockResolveProviderModelInfo.mockReturnValue({
      format: 'openai',
      modelID: 'model-a',
      parsed: { clean: 'model-a', contextWindow: 128000 },
    })
    mockReady.mockResolvedValue(undefined)
    mockRuntimeSession.mockImplementation(
      class {
        readonly runtimeSessionId: string
        readonly ready = async (): Promise<void> => mockReady()
        constructor(init: { opencodeSessionId: string }) {
          this.runtimeSessionId = init.opencodeSessionId
        }
      },
    )
  })

  it('starts in builtin mode when bootstrap modelProviderId is missing', async () => {
    const session = await createOpenCodeWorkerSession({ ...config, modelProviderId: undefined })
    expect(session).toBeDefined()
    expect(mockCreateServer).toHaveBeenCalledWith(
      'opencode',
      [],
      expect.objectContaining({ cwd: workdir, baseEnv: expect.any(Object) }),
    )
  })

  it('creates a standard V1 session and waits for its event stream before returning', async () => {
    const session = await createOpenCodeWorkerSession(config)

    expect(mockCreateServer).toHaveBeenCalledWith(
      'opencode',
      [expect.objectContaining({ providerId: 480203 })],
      expect.objectContaining({
        cwd: workdir,
        executable: '/home/user/.local/bin/opencode',
      }),
    )
    expect(mockCreateClient).toHaveBeenCalledWith({
      baseUrl: 'http://127.0.0.1:9999',
      directory: workdir,
    })
    expect(mockCreateSession).toHaveBeenCalledWith({
      body: { title: '艺爪编程会话 585616' },
      throwOnError: true,
    })
    expect(mockRuntimeSession).toHaveBeenCalledWith(
      expect.objectContaining({
        opencodeSessionId: 'ses-new',
        model: { modelID: 'model-a', providerID: 'provider-a' },
        contextWindow: 128000,
        systemPrompt: 'system-a',
      }),
    )
    expect(mockReady).toHaveBeenCalledOnce()
    expect(session.runtimeSessionId).toBe('ses-new')
  })

  it('passes compaction options with the product version when percent and window are set', async () => {
    await createOpenCodeWorkerSession({
      ...config,
      contextCompactionPercent: 75,
      contextWindow: 200_000,
    })

    expect(mockCreateServer).toHaveBeenCalledWith(
      'opencode',
      [expect.objectContaining({ providerId: 480203 })],
      expect.objectContaining({
        compaction: { percent: 75, contextWindow: 200_000, productVersion: 'opencode 1.18.23' },
      }),
    )
  })

  it('omits compaction when the percent or window is missing', async () => {
    await createOpenCodeWorkerSession({ ...config, contextCompactionPercent: 75 })
    expect(mockCreateServer.mock.calls.at(-1)?.[2]).not.toHaveProperty('compaction')

    await createOpenCodeWorkerSession({ ...config, contextWindow: 200_000 })
    expect(mockCreateServer.mock.calls.at(-1)?.[2]).not.toHaveProperty('compaction')
  })

  it('forwards reasoningEffort to the provider only for openai.chat', async () => {
    await createOpenCodeWorkerSession({
      ...config,
      modelApi: 'openai.chat',
      reasoningEffort: 'high',
    })
    expect(mockBuildProvider.mock.calls.at(-1)).toEqual([
      'provider-a',
      config.providerEnv,
      { reasoningEffort: 'high' },
    ])

    await createOpenCodeWorkerSession({
      ...config,
      modelApi: 'anthropic.messages',
      reasoningEffort: 'high',
    })
    expect(mockBuildProvider.mock.calls.at(-1)).toEqual(['provider-a', config.providerEnv, {}])
  })

  it('omits contextWindow when the model name has no window suffix', async () => {
    mockResolveProviderModelInfo.mockReturnValueOnce({
      format: 'openai',
      modelID: 'model-a',
      parsed: { clean: 'model-a' },
    })

    await createOpenCodeWorkerSession(config)

    expect(mockRuntimeSession.mock.calls.at(-1)?.[0]).not.toHaveProperty('contextWindow')
  })

  it('resumes through standard session.get without creating a replacement', async () => {
    const session = await createOpenCodeWorkerSession({ ...config, runtimeSessionId: 'ses-old' })

    expect(mockGetSession).toHaveBeenCalledWith({
      path: { id: 'ses-old' },
      throwOnError: true,
    })
    expect(mockCreateSession).not.toHaveBeenCalled()
    expect(mockReady).toHaveBeenCalledOnce()
    expect(session.runtimeSessionId).toBe('ses-old')
  })

  it('maps a standard NotFoundError regardless of status and closes the server', async () => {
    mockGetSession.mockRejectedValueOnce(
      new Error('session missing', { cause: { status: 200, body: { name: 'NotFoundError' } } }),
    )

    await expect(
      createOpenCodeWorkerSession({ ...config, runtimeSessionId: 'ses-missing' }),
    ).rejects.toMatchObject({
      name: 'RuntimeWorkerResumeInvalidError',
      reason: 'not_found',
    })
    expect(mockCreateSession).not.toHaveBeenCalled()
    expect(closeServer).toHaveBeenCalledOnce()
  })

  it('preserves unknown resume failures without creating a replacement', async () => {
    const fatal = new Error('unauthorized', { cause: { status: 401 } })
    mockGetSession.mockRejectedValueOnce(fatal)

    await expect(
      createOpenCodeWorkerSession({ ...config, runtimeSessionId: 'ses-old' }),
    ).rejects.toBe(fatal)
    expect(mockCreateSession).not.toHaveBeenCalled()
    expect(closeServer).toHaveBeenCalledOnce()
  })

  it('closes the server when V1 session creation fails', async () => {
    const fatal = new Error('provider rejected')
    mockCreateSession.mockRejectedValueOnce(fatal)

    await expect(createOpenCodeWorkerSession(config)).rejects.toBe(fatal)
    expect(closeServer).toHaveBeenCalledOnce()
  })

  it('does not close the server twice when the Runtime owns a failed V1 subscription', async () => {
    const failure = new Error('SSE unavailable')
    mockReady.mockImplementationOnce(async () => {
      closeServer()
      throw failure
    })

    await expect(createOpenCodeWorkerSession(config)).rejects.toBe(failure)
    expect(closeServer).toHaveBeenCalledOnce()
  })
})
