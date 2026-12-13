import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { WorkerStartConfig } from '../../../src/runtime/worker/worker-protocol'

const { mockQuery, mockResolveExternalProduct } = vi.hoisted(() => ({
  mockQuery: vi.fn(),
  mockResolveExternalProduct: vi.fn(),
}))

vi.mock('@qwen-code/sdk', () => ({ query: mockQuery }))
vi.mock('../../../src/runtime/external-product', () => ({
  resolveSessionStartupProduct: mockResolveExternalProduct,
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

let tempRoot: string

describe('createQwenWorkerSession', () => {
  beforeEach(() => {
    tempRoot = mkdtempSync(join(tmpdir(), 'qwen-adapter-test-'))
    vi.clearAllMocks()
    mockResolveExternalProduct.mockResolvedValue({
      executable: '/home/user/.local/bin/qwen',
      version: '0.22.0',
    })
  })

  afterEach(() => {
    rmSync(tempRoot, { recursive: true, force: true })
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

  describe('context compaction', () => {
    const sessionId = config.sessionId
    const storeDir = () => join(tempRoot, 'messages')

    function systemSettingsFixture(content: string): string {
      const path = join(tempRoot, 'etc', 'qwen', 'settings.json')
      mkdirSync(dirname(path), { recursive: true })
      writeFileSync(path, content)
      return path
    }

    it('merges the machine system settings into a task-private file with the threshold', async () => {
      mockQuery.mockReturnValue(queryStub())
      const sourcePath = systemSettingsFixture(`{
        // Qwen settings 支持 JSONC 注释
        "endpoint": "https://provider.example/v1",
        "model": { "name": "kept" },
        "context": { "autoCompactThreshold": 0.5, "other": "kept" }
      }`)

      await createQwenWorkerSession({
        ...config,
        // 这条用例只验证设置合并，用不带窗口后缀的模型，避免把窗口声明混进来。
        providerEnv: { ...config.providerEnv, ANTHROPIC_MODEL: 'model-a' },
        messageStorePath: join(storeDir(), 'a.sqlite'),
        contextCompactionPercent: 42,
        runtimeEnv: { PATH: '/managed/bin', QWEN_CODE_SYSTEM_SETTINGS_PATH: sourcePath },
      })

      const call = mockQuery.mock.calls.at(-1)?.[0] as {
        options: { env: Record<string, string> }
      }
      const settingsPath = call.options.env.QWEN_CODE_SYSTEM_SETTINGS_PATH
      expect(settingsPath).toBe(
        join(storeDir(), `qwen-system-settings-${sessionId}`, 'settings.json'),
      )
      expect(JSON.parse(readFileSync(settingsPath!, 'utf8'))).toEqual({
        endpoint: 'https://provider.example/v1',
        model: { name: 'kept' },
        context: { autoCompactThreshold: 0.42, other: 'kept' },
      })
      // 覆盖系统 settings 路径后仍指回原目录，机器级 system-defaults 不丢。
      expect(call.options.env.QWEN_CODE_SYSTEM_DEFAULTS_PATH).toBe(
        join(dirname(sourcePath), 'system-defaults.json'),
      )
      if (process.platform !== 'win32') {
        expect(statSync(settingsPath!).mode & 0o777).toBe(0o600)
      }
      // 全局/机器级文件保持原样，不被改写。
      expect(readFileSync(sourcePath, 'utf8')).toContain('"autoCompactThreshold": 0.5')
    })

    it('recognizes the [1m] model suffix and writes it into the per-session settings', async () => {
      mockQuery.mockReturnValue(queryStub())
      const sourcePath = systemSettingsFixture(`{
        "endpoint": "https://provider.example/v1",
        "model": { "name": "kept", "generationConfig": { "temperature": 0.2 } },
        "context": { "autoCompactThreshold": 0.5, "other": "kept" }
      }`)

      await createQwenWorkerSession({
        ...config,
        providerEnv: { ...config.providerEnv, ANTHROPIC_MODEL: 'deepseek-flash[1m]' },
        messageStorePath: join(storeDir(), 'c.sqlite'),
        contextCompactionPercent: 80,
        runtimeEnv: { PATH: '/managed/bin', QWEN_CODE_SYSTEM_SETTINGS_PATH: sourcePath },
      })

      const call = mockQuery.mock.calls.at(-1)?.[0] as {
        options: { env: Record<string, string> }
      }
      const settingsPath = call.options.env.QWEN_CODE_SYSTEM_SETTINGS_PATH
      expect(JSON.parse(readFileSync(settingsPath!, 'utf8'))).toEqual({
        endpoint: 'https://provider.example/v1',
        model: {
          name: 'kept',
          generationConfig: { temperature: 0.2, contextWindowSize: 1_000_000 },
        },
        context: { autoCompactThreshold: 0.8, other: 'kept' },
      })
    })

    it('applies the threshold in builtin mode too', async () => {
      mockQuery.mockReturnValue(queryStub())

      await createQwenWorkerSession({
        ...config,
        providerEnv: {},
        messageStorePath: join(storeDir(), 'b.sqlite'),
        contextCompactionPercent: 60,
        runtimeEnv: {
          PATH: '/managed/bin',
          QWEN_CODE_SYSTEM_SETTINGS_PATH: join(tempRoot, 'missing', 'settings.json'),
        },
      })

      const call = mockQuery.mock.calls.at(-1)?.[0] as {
        options: { env: Record<string, string> }
      }
      const settingsPath = call.options.env.QWEN_CODE_SYSTEM_SETTINGS_PATH
      expect(settingsPath).toBe(
        join(storeDir(), `qwen-system-settings-${sessionId}`, 'settings.json'),
      )
      expect(JSON.parse(readFileSync(settingsPath!, 'utf8'))).toEqual({
        context: { autoCompactThreshold: 0.6 },
      })
    })

    it('removes the task-private settings when startup fails', async () => {
      const query = queryStub()
      query.initialized = Promise.reject(new Error('boom'))
      mockQuery.mockReturnValue(query)

      await expect(
        createQwenWorkerSession({
          ...config,
          messageStorePath: join(storeDir(), 'd.sqlite'),
          contextCompactionPercent: 80,
          runtimeEnv: {
            PATH: '/managed/bin',
            QWEN_CODE_SYSTEM_SETTINGS_PATH: join(tempRoot, 'missing', 'settings.json'),
          },
        }),
      ).rejects.toThrow('boom')

      expect(existsSync(join(storeDir(), `qwen-system-settings-${sessionId}`))).toBe(false)
    })

    it('does not create a settings file when no threshold is configured', async () => {
      mockQuery.mockReturnValue(queryStub())

      await createQwenWorkerSession({
        ...config,
        messageStorePath: join(storeDir(), 'c.sqlite'),
      })

      const call = mockQuery.mock.calls.at(-1)?.[0] as {
        options: { env: Record<string, string> }
      }
      expect(call.options.env).not.toHaveProperty('QWEN_CODE_SYSTEM_SETTINGS_PATH')
      expect(existsSync(join(storeDir(), `qwen-system-settings-${sessionId}`))).toBe(false)
    })
  })

  describe('reasoning effort', () => {
    it('passes the configured effort to the SDK', async () => {
      mockQuery.mockReturnValue(queryStub())

      await createQwenWorkerSession({ ...config, reasoningEffort: 'high' })

      const call = mockQuery.mock.calls.at(-1)?.[0] as { options: Record<string, unknown> }
      expect(call.options.effort).toBe('high')
    })

    it('omits effort when no reasoning effort is configured', async () => {
      mockQuery.mockReturnValue(queryStub())

      await createQwenWorkerSession(config)

      const call = mockQuery.mock.calls.at(-1)?.[0] as { options: Record<string, unknown> }
      expect(call.options).not.toHaveProperty('effort')
    })

    it('rejects an unsupported effort before starting the SDK', async () => {
      await expect(
        createQwenWorkerSession({ ...config, reasoningEffort: 'minimal' }),
      ).rejects.toThrow('unsupported reasoningEffort: minimal')
      expect(mockQuery).not.toHaveBeenCalled()
    })
  })
})
