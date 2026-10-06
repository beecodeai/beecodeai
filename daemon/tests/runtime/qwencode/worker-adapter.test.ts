import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { WorkerStartConfig } from '../../../src/runtime/worker/worker-protocol'

const { mockQuery, mockResolveExternalProduct } = vi.hoisted(() => ({
  mockQuery: vi.fn(),
  mockResolveExternalProduct: vi.fn(),
}))

vi.mock('@qwen-code/sdk', () => ({ query: mockQuery }))
vi.mock('../../../src/runtime/external-product', () => ({
  resolveExternalProduct: mockResolveExternalProduct,
}))

import { createQwenWorkerSession } from '../../../src/runtime/qwencode/worker-adapter'

const config = {
  runtimeType: 'qwencode',
  sessionId: 754906,
  taskId: 1019,
  agentId: 529838,
  workdir: '/workspace/a',
  messageStorePath: '/messages/a.sqlite',
  runtimeEnv: {
    PATH: '/managed/bin',
  },
  providerEnv: {
    ANTHROPIC_AUTH_TOKEN: 'token-a',
    ANTHROPIC_BASE_URL: 'https://provider-a.example',
    ANTHROPIC_MODEL: 'model-a[128k]',
  },
  systemPrompt: 'system-a',
} as unknown as WorkerStartConfig

function queryStub(runtimeSessionId = config.sessionId) {
  return {
    initialized: Promise.resolve(),
    getSessionId: vi.fn(() => runtimeSessionId),
    interrupt: vi.fn().mockResolvedValue(undefined),
    close: vi.fn().mockResolvedValue(undefined),
    getContextUsage: vi.fn().mockResolvedValue(null),
    async *[Symbol.asyncIterator]() {},
  }
}

describe('createQwenWorkerSession', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mockResolveExternalProduct.mockResolvedValue({
      executable: '/home/user/.local/bin/qwen',
      version: '0.22.0',
    })
  })

  it('passes the official Windows npm JavaScript entrypoint to the SDK', async () => {
    mockResolveExternalProduct.mockResolvedValue({
      executable: 'C:\\Users\\tester\\AppData\\Roaming\\npm\\qwen.cmd',
      version: '0.22.0',
    })
    mockQuery.mockReturnValue(queryStub('qwen-native-id'))

    await createQwenWorkerSession(config)

    expect(mockQuery).toHaveBeenCalledWith({
      prompt: expect.anything(),
      options: expect.objectContaining({
        pathToQwenExecutable:
          'node:C:\\Users\\tester\\AppData\\Roaming\\npm\\node_modules\\@qwen-code\\qwen-code\\cli-entry.js',
      }),
    })
  })

  it('creates a new initialized Query with the existing Qwen behavior and returns its real ID', async () => {
    const query = queryStub('qwen-native-id')
    mockQuery.mockReturnValue(query)

    const session = await createQwenWorkerSession(config)

    expect(mockQuery).toHaveBeenCalledWith({
      prompt: expect.anything(),
      options: expect.objectContaining({
        cwd: '/workspace/a',
        pathToQwenExecutable: '/home/user/.local/bin/qwen',
        model: 'model-a',
        authType: 'anthropic',
        sessionId: expect.stringMatching(
          /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i,
        ),
        resume: undefined,
        permissionMode: 'yolo',
        includePartialMessages: false,
        excludeTools: ['ask_user_question', 'exit_plan_mode'],
        systemPrompt: { type: 'preset', preset: 'qwen_code', append: 'system-a' },
        env: expect.objectContaining({
          ANTHROPIC_AUTH_TOKEN: 'token-a',
          ANTHROPIC_API_KEY: 'token-a',
          PATH: '/managed/bin',
        }),
      }),
    })
    expect(query.getSessionId).toHaveBeenCalled()
    expect(session.runtimeSessionId).toBe('qwen-native-id')
  })

  it('preserves OpenAI provider mapping and omits an absent system prompt', async () => {
    mockQuery.mockReturnValue(queryStub())

    await createQwenWorkerSession({
      ...config,
      providerEnv: {
        OPENAI_API_KEY: 'openai-key',
        OPENAI_BASE_URL: 'https://openai.example/v1',
        OPENAI_MODEL: 'gpt-5.1[256k]',
      },
      systemPrompt: undefined,
    })

    expect(mockQuery).toHaveBeenCalledWith({
      prompt: expect.anything(),
      options: expect.objectContaining({
        authType: 'openai',
        pathToQwenExecutable: '/home/user/.local/bin/qwen',
        model: 'gpt-5.1',
        systemPrompt: undefined,
        env: expect.objectContaining({
          OPENAI_API_KEY: 'openai-key',
          OPENAI_BASE_URL: 'https://openai.example/v1',
          OPENAI_MODEL: 'gpt-5.1[256k]',
        }),
      }),
    })
  })

  it('does not overwrite an explicit Anthropic API key with the auth token', async () => {
    mockQuery.mockReturnValue(queryStub())

    await createQwenWorkerSession({
      ...config,
      providerEnv: {
        ANTHROPIC_AUTH_TOKEN: 'token-a',
        ANTHROPIC_API_KEY: 'explicit-key',
        ANTHROPIC_BASE_URL: 'https://provider-a.example',
        ANTHROPIC_MODEL: 'model-a[128k]',
      },
    })

    expect(mockQuery).toHaveBeenCalledWith({
      prompt: expect.anything(),
      options: expect.objectContaining({
        env: expect.objectContaining({ ANTHROPIC_API_KEY: 'explicit-key' }),
      }),
    })
  })

  it.each([
    ['OPENAI_BASE_URL', { OPENAI_API_KEY: 'key', OPENAI_MODEL: 'model' }],
    ['OPENAI_API_KEY', { OPENAI_BASE_URL: 'https://provider.test/v1', OPENAI_MODEL: 'model' }],
    ['ANTHROPIC_BASE_URL', { ANTHROPIC_AUTH_TOKEN: 'token', ANTHROPIC_MODEL: 'model' }],
    [
      'ANTHROPIC_AUTH_TOKEN',
      { ANTHROPIC_BASE_URL: 'https://provider.test', ANTHROPIC_MODEL: 'model' },
    ],
  ])('rejects an incomplete provider missing %s', async (missingKey, providerEnv) => {
    await expect(createQwenWorkerSession({ ...config, providerEnv })).rejects.toThrow(
      `${missingKey} is required`,
    )
    expect(mockQuery).not.toHaveBeenCalled()
  })

  it('does not force an auth type in builtin mode so Qwen reads its own settings', async () => {
    mockQuery.mockReturnValue(queryStub())

    await createQwenWorkerSession({ ...config, providerEnv: {} })

    const call = mockQuery.mock.calls.at(-1)?.[0] as { options: Record<string, unknown> }
    expect(call.options).not.toHaveProperty('authType')
    expect(call.options).toMatchObject({ model: undefined })
  })

  it.each([
    ['openai', { OPENAI_BASE_URL: 'https://provider.test/v1', OPENAI_API_KEY: 'key' }],
    ['anthropic', { ANTHROPIC_BASE_URL: 'https://provider.test', ANTHROPIC_AUTH_TOKEN: 'token' }],
  ])(
    'uses the Runtime default model for %s when the Provider model is omitted',
    async (authType, providerEnv) => {
      mockQuery.mockReturnValue(queryStub())

      await createQwenWorkerSession({ ...config, providerEnv })

      expect(mockQuery).toHaveBeenCalledWith({
        prompt: expect.anything(),
        options: expect.objectContaining({ authType, model: undefined }),
      })
    },
  )

  it('uses the SDK resume option and maps only the exact missing-session startup signal', async () => {
    const missingId = '11111111-1111-4111-8111-111111111111'
    mockQuery.mockImplementation(({ options }) => {
      options.stderr(
        `2026-07-31 [DEBUG] [ProcessTransport] No saved session found with ID ${missingId}. Run \`qwen --resume\` without an ID to choose from existing sessions.\n`,
      )
      return {
        ...queryStub(missingId),
        initialized: Promise.reject(new Error('CLI process exited with code 1')),
      }
    })

    await expect(
      createQwenWorkerSession({ ...config, runtimeSessionId: missingId }),
    ).rejects.toMatchObject({
      name: 'RuntimeWorkerResumeInvalidError',
      reason: 'not_found',
    })

    expect(mockQuery).toHaveBeenCalledWith(
      expect.objectContaining({
        options: expect.objectContaining({ resume: missingId, sessionId: undefined }),
      }),
    )
  })

  it('does not let SDK close hang prevent an exact missing-session result', async () => {
    vi.useFakeTimers()
    try {
      const missingId = '33333333-3333-4333-8333-333333333333'
      const close = vi.fn(() => new Promise<void>(() => undefined))
      mockQuery.mockImplementation(({ options }) => {
        options.stderr(
          `No saved session found with ID ${missingId}. Run \`qwen --resume\` without an ID to choose from existing sessions.`,
        )
        return {
          ...queryStub(missingId),
          initialized: Promise.reject(new Error('CLI process exited with code 1')),
          close,
        }
      })

      const outcomePromise = createQwenWorkerSession({
        ...config,
        runtimeSessionId: missingId,
      }).catch((error) => error)
      await vi.advanceTimersByTimeAsync(1_000)
      const outcome = await Promise.race([outcomePromise, Promise.resolve('still-pending')])

      expect(outcome).toMatchObject({
        name: 'RuntimeWorkerResumeInvalidError',
        reason: 'not_found',
      })
      expect(close).toHaveBeenCalledOnce()
    } finally {
      vi.useRealTimers()
    }
  })

  it('fails startup when the real SDK leaves initialized pending after CLI exit', async () => {
    const missingId = '44444444-4444-4444-8444-444444444444'
    mockQuery.mockImplementation(({ options }) => {
      options.stderr(
        `[DEBUG] [ProcessTransport] No saved session found with ID ${missingId}. Run \`qwen --resume\` without an ID to choose from existing sessions.`,
      )
      options.stderr('[ERROR] [ProcessTransport] CLI process exited with code 1')
      return {
        ...queryStub(missingId),
        initialized: new Promise<void>(() => undefined),
      }
    })

    const outcome = await Promise.race([
      createQwenWorkerSession({ ...config, runtimeSessionId: missingId }).catch((error) => error),
      new Promise<'still-pending'>((resolve) => setTimeout(() => resolve('still-pending'), 25)),
    ])

    expect(outcome).toMatchObject({
      name: 'RuntimeWorkerResumeInvalidError',
      reason: 'not_found',
    })
  })

  it('keeps auth, provider, network, and unknown startup failures fatal', async () => {
    const fatal = new Error('CLI process exited with code 1')
    const close = vi.fn().mockResolvedValue(undefined)
    mockQuery.mockImplementation(({ options }) => {
      options.stderr('2026-07-31 [ERROR] [ProcessTransport] authentication failed\n')
      return {
        ...queryStub(config.sessionId),
        initialized: Promise.reject(fatal),
        close,
      }
    })

    await expect(
      createQwenWorkerSession({ ...config, runtimeSessionId: config.sessionId }),
    ).rejects.toBe(fatal)
    expect(close).toHaveBeenCalledOnce()
  })
})
