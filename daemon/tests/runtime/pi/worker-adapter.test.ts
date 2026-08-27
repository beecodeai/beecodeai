import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { ResolvedWorkerConfig } from '../../../src/runtime/worker/worker-protocol'

const mocks = vi.hoisted(() => {
  const session = {
    sessionId: 'pi-sdk-session',
    subscribe: vi.fn(() => () => undefined),
    prompt: vi.fn(),
    steer: vi.fn(),
    abort: vi.fn(),
    dispose: vi.fn(),
  }
  const model = { provider: 'deepseek', id: 'deepseek-v4-pro' }
  const modelRuntime = {
    setRuntimeApiKey: vi.fn(),
    registerProvider: vi.fn(),
    getModel: vi.fn(() => model),
  }
  const settingsManager = { kind: 'settings' }
  const resourceLoader = { reload: vi.fn() }
  return {
    session,
    model,
    modelRuntime,
    settingsManager,
    resourceLoader,
    resourceLoaderOptions: undefined as Record<string, unknown> | undefined,
    sessionCreate: vi.fn(),
    sessionList: vi.fn(),
    sessionOpen: vi.fn(),
    createAgentSession: vi.fn(async () => ({ session })),
  }
})

vi.mock('@earendil-works/pi-coding-agent', () => ({
  ModelRuntime: { create: vi.fn(async () => mocks.modelRuntime) },
  SettingsManager: { create: vi.fn(() => mocks.settingsManager) },
  SessionManager: {
    create: mocks.sessionCreate,
    list: mocks.sessionList,
    open: mocks.sessionOpen,
  },
  DefaultResourceLoader: vi.fn(function (
    this: Record<string, unknown>,
    options: Record<string, unknown>,
  ) {
    mocks.resourceLoaderOptions = options
    Object.assign(this, mocks.resourceLoader)
  }),
  createAgentSession: mocks.createAgentSession,
  getAgentDir: vi.fn(() => '/home/user/.pi/agent'),
}))

const imageGuard = { name: 'beecodeai-image-read-guard', factory: vi.fn() }
vi.mock('../../../src/runtime/pi/hooks', () => ({
  buildImageReadGuardExtension: vi.fn(() => imageGuard),
}))

import {
  classifyPiResumeFailure,
  createPiWorkerSession,
  PiResumeInvalidError,
} from '../../../src/runtime/pi/worker-adapter'

function config(overrides: Partial<ResolvedWorkerConfig> = {}): ResolvedWorkerConfig {
  return {
    sessionId: 335153,
    taskId: 1013,
    agentId: 603396,
    workdir: '/work',
    messageStorePath: '/messages/s1.sqlite',
    sessionDir: '/sessions/pi',
    provider: 'deepseek',
    modelId: 'deepseek-v4-pro',
    providerEnv: {
      DEEPSEEK_API_KEY: 'secret',
      DEEPSEEK_BASE_URL: 'https://provider.example/v1',
    },
    runtimeEnv: { PATH: '/daemon/bin:/usr/bin' },
    ...overrides,
  }
}

describe('Pi Worker adapter', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.resourceLoaderOptions = undefined
    mocks.modelRuntime.getModel.mockReturnValue(mocks.model)
    mocks.sessionCreate.mockReturnValue({ kind: 'fresh-session-manager' })
    mocks.sessionList.mockResolvedValue([])
    mocks.sessionOpen.mockReturnValue({ kind: 'resumed-session-manager' })
    mocks.createAgentSession.mockResolvedValue({ session: mocks.session })
  })

  it('creates a fixed-id SDK session with explicit provider and resources', async () => {
    const session = await createPiWorkerSession(config({ systemPrompt: 'system prompt' }))

    expect(session.runtimeSessionId).toEqual(expect.any(String))
    expect(mocks.sessionCreate).toHaveBeenCalledWith('/work', '/sessions/pi', {
      id: session.runtimeSessionId,
    })
    const { SettingsManager } = await import('@earendil-works/pi-coding-agent')
    expect(SettingsManager.create).toHaveBeenCalledWith('/work', '/home/user/.pi/agent')
    const { ModelRuntime } = await import('@earendil-works/pi-coding-agent')
    expect(ModelRuntime.create).toHaveBeenCalledWith({
      authPath: '/sessions/pi/auth.json',
      modelsPath: null,
      refreshOnCreate: false,
    })
    expect(mocks.modelRuntime.setRuntimeApiKey).toHaveBeenCalledWith('deepseek', 'secret')
    expect(mocks.modelRuntime.registerProvider).toHaveBeenCalledWith(
      'deepseek',
      expect.objectContaining({
        baseUrl: 'https://provider.example/v1',
        models: [
          expect.objectContaining({
            id: 'deepseek-v4-pro',
            api: 'openai-completions',
            baseUrl: 'https://provider.example/v1',
          }),
        ],
      }),
    )
    expect(mocks.modelRuntime.getModel).toHaveBeenCalledWith('deepseek', 'deepseek-v4-pro')
    expect(mocks.resourceLoaderOptions).toMatchObject({
      cwd: '/work',
      agentDir: '/home/user/.pi/agent',
      settingsManager: mocks.settingsManager,
      extensionFactories: [imageGuard],
      noExtensions: true,
      noPromptTemplates: true,
      noThemes: true,
      appendSystemPrompt: ['system prompt'],
    })
    expect(mocks.resourceLoaderOptions).not.toHaveProperty('noSkills')
    expect(mocks.resourceLoaderOptions).not.toHaveProperty('noContextFiles')
    expect(mocks.resourceLoader.reload).toHaveBeenCalledOnce()
    expect(mocks.createAgentSession).toHaveBeenCalledWith({
      cwd: '/work',
      modelRuntime: mocks.modelRuntime,
      model: mocks.model,
      sessionManager: { kind: 'fresh-session-manager' },
      settingsManager: mocks.settingsManager,
      resourceLoader: mocks.resourceLoader,
    })
    await session.close()
  })

  it('resumes by resolving the exact session ID to its JSONL path', async () => {
    mocks.sessionList.mockResolvedValue([
      { id: 'pi-other', path: '/sessions/pi/other.jsonl' },
      { id: 'pi-existing', path: '/sessions/pi/existing.jsonl' },
    ])

    const session = await createPiWorkerSession(config({ runtimeSessionId: 'pi-existing' }))

    expect(session.runtimeSessionId).toBe('pi-existing')
    expect(mocks.sessionList).toHaveBeenCalledWith('/work', '/sessions/pi')
    expect(mocks.sessionOpen).toHaveBeenCalledWith(
      '/sessions/pi/existing.jsonl',
      '/sessions/pi',
      '/work',
    )
    expect(mocks.sessionCreate).not.toHaveBeenCalled()
    await session.close()
  })

  it('returns resume-invalid when the exact persisted session does not exist', async () => {
    mocks.sessionList.mockResolvedValue([{ id: 'pi-other', path: '/sessions/pi/other.jsonl' }])

    const error = await createPiWorkerSession(config({ runtimeSessionId: 'pi-missing' })).catch(
      (cause: unknown) => cause,
    )

    expect(error).toBeInstanceOf(PiResumeInvalidError)
    expect((error as PiResumeInvalidError).reason).toBe('not_found')
    expect(mocks.sessionOpen).not.toHaveBeenCalled()
  })

  it('classifies corrupt persisted session open failures as resume-invalid', async () => {
    mocks.sessionList.mockResolvedValue([{ id: 'pi-broken', path: '/sessions/pi/broken.jsonl' }])
    mocks.sessionOpen.mockImplementationOnce(() => {
      throw new Error('Unexpected token at line 1')
    })

    const error = await createPiWorkerSession(config({ runtimeSessionId: 'pi-broken' })).catch(
      (cause: unknown) => cause,
    )

    expect(error).toBeInstanceOf(PiResumeInvalidError)
    expect((error as PiResumeInvalidError).reason).toBe('corrupt')
  })

  it('keeps provider, model, and network startup failures fatal', async () => {
    mocks.createAgentSession.mockRejectedValueOnce(new Error('401 unauthorized API key'))

    await expect(createPiWorkerSession(config())).rejects.toThrow('401 unauthorized API key')
  })

  it('rejects models that are absent from the SDK registry', async () => {
    mocks.modelRuntime.getModel.mockReturnValueOnce(undefined)

    await expect(createPiWorkerSession(config())).rejects.toThrow(
      'Pi model not found: deepseek/deepseek-v4-pro',
    )
    expect(mocks.createAgentSession).not.toHaveBeenCalled()
  })
  it.each([
    {
      provider: 'anthropic',
      providerEnv: {
        ANTHROPIC_API_KEY: 'secret',
        ANTHROPIC_BASE_URL: 'https://anthropic.example',
      },
      expectedApi: 'anthropic-messages',
    },
    {
      provider: 'openai',
      providerEnv: {
        OPENAI_API_KEY: 'secret',
        OPENAI_BASE_URL: 'https://openai.example/v1',
      },
      expectedApi: 'openai-completions',
    },
  ])('registers $provider with $expectedApi', async ({ provider, providerEnv, expectedApi }) => {
    await createPiWorkerSession(
      config({
        provider,
        modelId: 'test-model',
        providerEnv,
      }),
    )

    expect(mocks.modelRuntime.registerProvider).toHaveBeenCalledWith(
      provider,
      expect.objectContaining({
        models: [expect.objectContaining({ api: expectedApi })],
      }),
    )
  })
})

describe('Pi Worker resume failure classification', () => {
  it.each([
    ["No session found matching 'missing'", 'not_found'],
    ['Session file is not a valid pi session: broken.jsonl', 'corrupt'],
    ['Unexpected token at line 1', 'corrupt'],
    ['Unsupported session schema version 99', 'incompatible'],
  ] as const)('classifies %s as %s', (message, expected) => {
    expect(classifyPiResumeFailure(new Error(message))).toBe(expected)
  })

  it.each([
    '401 unauthorized API key',
    'provider model not found',
    'connect ECONNREFUSED api.example.com',
    'socket timed out',
    'unknown startup failure',
  ])('keeps non-session failure fatal: %s', (message) => {
    expect(classifyPiResumeFailure(new Error(message))).toBeUndefined()
  })
})
