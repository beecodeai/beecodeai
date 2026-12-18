import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { WorkerStartConfig } from '../../../src/runtime/worker/worker-protocol'

const mocks = vi.hoisted(() => ({
  buildProvider: vi.fn(),
  createServer: vi.fn(),
  createClient: vi.fn(),
  resolveProduct: vi.fn(),
  resolveProviderModelInfo: vi.fn(),
  createSession: vi.fn(),
  getSession: vi.fn(),
  createRuntimeSession: vi.fn(),
  ready: vi.fn(),
  isSessionNotFound: vi.fn(),
  closeServer: vi.fn(),
}))

vi.mock('../../../src/services/opencode-server.js', () => ({
  buildOpencodeProviderFromEnv: (...args: unknown[]) => mocks.buildProvider(...args),
}))
vi.mock('../../../src/services/opencode-v2-server.js', () => ({
  createOpenCodeV2Server: (...args: unknown[]) => mocks.createServer(...args),
  createOpenCodeV2Client: (...args: unknown[]) => mocks.createClient(...args),
}))
vi.mock('../../../src/runtime/opencode/product.js', () => ({
  resolveOpenCodeSessionProduct: (...args: unknown[]) => mocks.resolveProduct(...args),
}))
vi.mock('../../../src/services/model-utils.js', () => ({
  resolveProviderModelInfo: (...args: unknown[]) => mocks.resolveProviderModelInfo(...args),
}))
vi.mock('@opencode/client', () => ({
  isSessionNotFoundError: (...args: unknown[]) => mocks.isSessionNotFound(...args),
}))
vi.mock('../../../src/runtime/opencode/OpenCodeRuntimeSession.js', () => ({
  OpenCodeRuntimeSession: mocks.createRuntimeSession,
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
  systemPromptFile: '/data/runtime/opencode/585616.md',
}

describe('createOpenCodeWorkerSession', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.buildProvider.mockReturnValue({
      providerId: 480203,
      providerKey: 'provider-a',
      modelID: 'model-a',
      apiKey: 'key-a',
      baseURL: 'https://provider-a.example/v1',
      format: 'openai',
    })
    mocks.resolveProduct.mockResolvedValue({
      kind: 'cli',
      executable: '/home/user/.local/bin/opencode',
      version: 'opencode v2.6.3',
    })
    mocks.resolveProviderModelInfo.mockReturnValue({
      format: 'openai',
      modelID: 'model-a',
      parsed: { clean: 'model-a', contextWindow: 128000 },
    })
    mocks.createServer.mockResolvedValue({
      baseUrl: 'http://127.0.0.1:9999',
      url: 'http://127.0.0.1:9999',
      password: 'pw',
      username: 'opencode',
      close: mocks.closeServer,
    })
    mocks.createClient.mockReturnValue({
      session: { create: mocks.createSession, get: mocks.getSession },
    })
    mocks.createSession.mockResolvedValue({ id: 'ses-new' })
    mocks.getSession.mockResolvedValue({ id: 'ses-old' })
    mocks.ready.mockResolvedValue(undefined)
    mocks.createRuntimeSession.mockImplementation(
      class {
        readonly runtimeSessionId: string
        readonly ready = async (): Promise<void> => mocks.ready()
        constructor(init: { opencodeSessionId: string }) {
          this.runtimeSessionId = init.opencodeSessionId
        }
      },
    )
    mocks.isSessionNotFound.mockReturnValue(false)
  })

  it('builtin mode uses no providers and strips provider env', async () => {
    const session = await createOpenCodeWorkerSession({ ...config, modelProviderId: undefined })
    expect(session).toBeDefined()
    expect(mocks.createServer).toHaveBeenCalledWith(
      expect.objectContaining({
        executable: '/home/user/.local/bin/opencode',
        providers: [],
        baseEnv: expect.any(Object),
        cwd: workdir,
      }),
    )
  })

  it('creates a v2 session with the resolved model and waits for the event stream', async () => {
    const session = await createOpenCodeWorkerSession(config)
    expect(mocks.createServer).toHaveBeenCalledWith(
      expect.objectContaining({
        executable: '/home/user/.local/bin/opencode',
        providers: [expect.objectContaining({ providerId: 480203 })],
        systemPromptFile: '/data/runtime/opencode/585616.md',
      }),
    )
    expect(mocks.createSession).toHaveBeenCalledWith(
      expect.objectContaining({
        title: '艺爪编程会话 585616',
        location: { directory: workdir },
        model: { id: 'model-a', providerID: 'provider-a' },
      }),
    )
    expect(mocks.createRuntimeSession).toHaveBeenCalledWith(
      expect.objectContaining({
        opencodeSessionId: 'ses-new',
        model: { providerID: 'provider-a', modelID: 'model-a' },
        contextWindow: 128000,
        serverInstance: expect.any(Object),
      }),
    )
    expect(mocks.ready).toHaveBeenCalledOnce()
    expect(session.runtimeSessionId).toBe('ses-new')
  })

  it('passes compaction options with the product version', async () => {
    await createOpenCodeWorkerSession({
      ...config,
      contextCompactionPercent: 75,
      contextWindow: 200_000,
    })
    expect(mocks.createServer).toHaveBeenCalledWith(
      expect.objectContaining({
        compaction: { percent: 75, contextWindow: 200_000, productVersion: 'opencode v2.6.3' },
      }),
    )
  })

  it('resumes through session.get without creating a replacement', async () => {
    const session = await createOpenCodeWorkerSession({ ...config, runtimeSessionId: 'ses-old' })
    expect(mocks.getSession).toHaveBeenCalledWith({ sessionID: 'ses-old' })
    expect(mocks.createSession).not.toHaveBeenCalled()
    expect(session.runtimeSessionId).toBe('ses-old')
  })

  it('maps a session-not-found resume to RuntimeWorkerResumeInvalidError', async () => {
    const notFound = Object.assign(new Error('not found'), { name: 'SessionNotFoundError' })
    mocks.getSession.mockRejectedValue(notFound)
    mocks.isSessionNotFound.mockImplementation((error: unknown) => error === notFound)
    await expect(
      createOpenCodeWorkerSession({ ...config, runtimeSessionId: 'ses-missing' }),
    ).rejects.toThrow()
    expect(mocks.closeServer).toHaveBeenCalled()
  })

  it('closes the server when session creation fails', async () => {
    mocks.createSession.mockRejectedValue(new Error('create failed'))
    await expect(createOpenCodeWorkerSession(config)).rejects.toThrow('create failed')
    expect(mocks.closeServer).toHaveBeenCalledOnce()
  })

  it('propagates the v1 version gate without creating a server', async () => {
    mocks.resolveProduct.mockRejectedValue(new Error('OpenCode 需要 2.0.0 或更高版本'))
    await expect(createOpenCodeWorkerSession(config)).rejects.toThrow(
      'OpenCode 需要 2.0.0 或更高版本',
    )
    expect(mocks.createServer).not.toHaveBeenCalled()
  })
})
