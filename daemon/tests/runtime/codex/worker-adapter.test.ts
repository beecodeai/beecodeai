import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest'
import type { IRuntimeSession } from '../../../src/runtime/interface'
import type { WorkerStartConfig } from '../../../src/runtime/worker/worker-protocol'
import { RuntimeWorkerResumeInvalidError } from '../../../src/runtime/worker/worker-protocol'

const mocks = vi.hoisted(() => ({
  createClient: vi.fn(),
  threadStart: vi.fn(),
  threadResume: vi.fn(),
  close: vi.fn(),
  onNotification: vi.fn(),
  onRequest: vi.fn(),
  getBundledModel: vi.fn(),
  notificationListeners: [] as Array<(notification: { method?: string; params?: unknown }) => void>,
  requestListeners: [] as Array<(request: unknown) => void>,
  unsubscribe: vi.fn(),
  resolveSessionStartupProduct: vi.fn(),
}))

vi.mock('codex-app-server-client', () => ({
  createClient: (...args: unknown[]) => mocks.createClient(...args),
}))

vi.mock('../../../src/runtime/external-product.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../src/runtime/external-product.js')>()),
  resolveSessionStartupProduct: (...args: unknown[]) => mocks.resolveSessionStartupProduct(...args),
}))

vi.mock('../../../src/runtime/codex/model-catalog.js', () => ({
  getCodexBundledModel: (...args: unknown[]) => mocks.getBundledModel(...args),
}))

import { createCodexWorkerSession } from '../../../src/runtime/codex/worker-adapter'

const codexCatalogDir = mkdtempSync(join(tmpdir(), 'codex-worker-catalogs-'))

afterAll(() => {
  rmSync(codexCatalogDir, { recursive: true, force: true })
})

function config(overrides: Partial<WorkerStartConfig> = {}): WorkerStartConfig {
  return {
    runtimeType: 'codex',
    sessionId: 585616,
    taskId: 1019,
    agentId: 529838,
    wrappersDir: '/sessions/task-a/wrappers',
    codexCatalogDir,
    workdir: '/workspace/a',
    messageStorePath: '/messages.sqlite',
    runtimeEnv: {
      HOME: '/home/session-a',
      PATH: '/session/bin:/usr/bin',
      OPENAI_API_KEY: 'outer-session-key',
      OPENAI_BASE_URL: 'https://outer-session.test/v1',
      OPENAI_MODEL: 'outer-session-model',
      ANTHROPIC_AUTH_TOKEN: 'outer-anthropic-key',
    },
    providerEnv: {
      OPENAI_API_KEY: 'provider-key',
      OPENAI_BASE_URL: 'https://provider.test/v1',
      OPENAI_MODEL: 'external-model[128k]',
    },
    modelProviderId: 'provider-a',
    systemPrompt: 'session system prompt',
    ...overrides,
  }
}

describe('createCodexWorkerSession', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.notificationListeners = []
    mocks.requestListeners = []
    mocks.threadStart.mockResolvedValue({ thread: { id: 'thread-new' } })
    mocks.threadResume.mockResolvedValue(undefined)
    mocks.close.mockResolvedValue(undefined)
    mocks.getBundledModel.mockResolvedValue(undefined)
    mocks.resolveSessionStartupProduct.mockResolvedValue({
      executable: '/home/user/.local/bin/codex',
      version: 'codex-cli 1.2.3',
    })
    mocks.onNotification.mockImplementation((listener) => {
      mocks.notificationListeners.push(listener)
      return () => {
        mocks.unsubscribe()
        mocks.notificationListeners = mocks.notificationListeners.filter(
          (candidate) => candidate !== listener,
        )
      }
    })
    mocks.onRequest.mockImplementation((listener) => {
      mocks.requestListeners.push(listener)
      return () => {
        mocks.unsubscribe()
        mocks.requestListeners = mocks.requestListeners.filter(
          (candidate) => candidate !== listener,
        )
      }
    })
    mocks.createClient.mockResolvedValue({
      thread: { start: mocks.threadStart, resume: mocks.threadResume },
      turn: { start: vi.fn(), steer: vi.fn(), interrupt: vi.fn() },
      close: mocks.close,
      onNotification: mocks.onNotification,
      onRequest: mocks.onRequest,
    })
  })

  async function collectOutputs(session: IRuntimeSession): Promise<
    Array<{
      raw?: { method?: string; type?: string }
      rawContentType?: string
      normalized: unknown[]
    }>
  > {
    const outputs: Array<{
      raw?: { method?: string; type?: string }
      rawContentType?: string
      normalized: unknown[]
    }> = []
    const stream = (async () => {
      for await (const output of session.messages()) outputs.push(output as never)
    })()
    await new Promise((resolve) => setTimeout(resolve, 20))
    await session.close()
    await stream
    return outputs
  }

  function fireNotification(method: string, params: Record<string, unknown>): void {
    for (const listener of [...mocks.notificationListeners]) listener({ method, params })
  }

  function fireRequest(request: unknown): void {
    for (const listener of [...mocks.requestListeners]) listener(request)
  }

  it('starts the real thread and returns its thread ID after building the isolated client config', async () => {
    const session = await createCodexWorkerSession(config())

    expect(session.runtimeSessionId).toBe('thread-new')
    expect(mocks.createClient).toHaveBeenCalledWith(
      expect.objectContaining({
        clientInfo: { name: 'beecodeai-worker', version: '0.1.0' },
        command: '/home/user/.local/bin/codex',
        cwd: '/workspace/a',
        args: expect.arrayContaining([
          'sandbox_mode="danger-full-access"',
          'approval_policy="never"',
          'projects={ "/workspace/a" = { trust_level = "trusted" } }',
        ]),
        env: expect.objectContaining({
          HOME: '/home/session-a',
          PATH: '/session/bin:/usr/bin',
          CODEX_API_KEY: 'provider-key',
        }),
      }),
    )
    expect(mocks.getBundledModel).toHaveBeenCalledWith(
      'external-model',
      '/home/user/.local/bin/codex',
      [],
    )
    const clientEnv = mocks.createClient.mock.calls[0][0].env as Record<string, string>
    expect(clientEnv).not.toHaveProperty('OPENAI_API_KEY')
    expect(clientEnv).not.toHaveProperty('OPENAI_BASE_URL')
    expect(clientEnv).not.toHaveProperty('OPENAI_MODEL')
    expect(clientEnv).not.toHaveProperty('ANTHROPIC_AUTH_TOKEN')
    expect(mocks.threadStart).toHaveBeenCalledWith(
      expect.objectContaining({
        cwd: '/workspace/a',
        model: 'external-model',
        developerInstructions: 'session system prompt',
      }),
    )
  })

  it('runs the official Windows npm command shim through ComSpec', async () => {
    mocks.resolveSessionStartupProduct.mockResolvedValue({
      executable: 'C:\\Users\\tester\\AppData\\Roaming\\npm\\codex.cmd',
      version: 'codex-cli 0.149.0',
    })

    await createCodexWorkerSession(
      config({
        runtimeEnv: {
          ...config().runtimeEnv,
          ComSpec: 'C:\\Windows\\System32\\cmd.exe',
        },
      }),
    )

    expect(mocks.getBundledModel).toHaveBeenCalledWith(
      'external-model',
      'C:\\Windows\\System32\\cmd.exe',
      ['/d', '/s', '/c', 'C:\\Users\\tester\\AppData\\Roaming\\npm\\codex.cmd'],
    )
    expect(mocks.createClient).toHaveBeenCalledWith(
      expect.objectContaining({
        command: 'C:\\Windows\\System32\\cmd.exe',
        args: expect.arrayContaining([
          '/d',
          '/s',
          '/c',
          'C:\\Users\\tester\\AppData\\Roaming\\npm\\codex.cmd',
          'app-server',
        ]),
      }),
    )
  })

  it('keeps generated model catalogs isolated by modelProviderId', async () => {
    await createCodexWorkerSession(config({ modelProviderId: 'provider-a' }))
    await createCodexWorkerSession(config({ modelProviderId: 'provider-b' }))

    const firstArgs = mocks.createClient.mock.calls[0][0].args as string[]
    const secondArgs = mocks.createClient.mock.calls[1][0].args as string[]
    const firstCatalogArg = firstArgs.find((arg) => arg.startsWith('model_catalog_json='))
    const secondCatalogArg = secondArgs.find((arg) => arg.startsWith('model_catalog_json='))
    expect(firstCatalogArg).toContain('provider-cHJvdmlkZXItYQ.json')
    expect(secondCatalogArg).toContain('provider-cHJvdmlkZXItYg.json')
    expect(firstCatalogArg).not.toBe(secondCatalogArg)
    const catalogPath = JSON.parse(firstCatalogArg!.slice('model_catalog_json='.length))
    expect(catalogPath).toMatch(new RegExp(`^${codexCatalogDir}/`))
    expect(JSON.parse(readFileSync(catalogPath, 'utf8')).models[0]).toMatchObject({
      slug: 'external-model',
      display_name: 'external-model',
      context_window: 128000,
      max_context_window: 128000,
    })
  })

  it('omits auto compaction when only the bundled catalog declares a window', async () => {
    mocks.getBundledModel.mockResolvedValue({
      slug: 'gpt-5.6-terra',
      context_window: 272000,
      max_context_window: 272000,
      effective_context_window_percent: 95,
    })

    await createCodexWorkerSession(
      config({
        providerEnv: { OPENAI_API_KEY: 'provider-key', OPENAI_MODEL: 'gpt-5.6-terra' },
      }),
    )

    const args = mocks.createClient.mock.calls[0][0].args as string[]
    expect(args.some((arg) => arg.startsWith('model_auto_compact_token_limit='))).toBe(false)
    expect(args.some((arg) => arg.startsWith('model_catalog_json='))).toBe(false)
  })

  it('passes a smaller explicit window to a bundled model without replacing its catalog', async () => {
    mocks.getBundledModel.mockResolvedValue({
      slug: 'gpt-5.6-terra',
      max_context_window: 272000,
    })

    await createCodexWorkerSession(
      config({
        contextWindow: 100_000,
        providerEnv: {
          OPENAI_API_KEY: 'provider-key',
          OPENAI_MODEL: 'gpt-5.6-terra',
          OPENAI_MODEL_CONTEXT_WINDOW: '100000',
        },
      }),
    )

    const args = mocks.createClient.mock.calls[0][0].args as string[]
    expect(args).toContain('model_context_window=100000')
    expect(args).toContain('model_auto_compact_token_limit=70000')
    expect(args.some((arg) => arg.startsWith('model_catalog_json='))).toBe(false)
  })

  it('defaults to 70% of the declared context window when the compaction percent is null or absent', async () => {
    for (const contextCompactionPercent of [null, undefined]) {
      mocks.createClient.mockClear()
      await createCodexWorkerSession(
        config({
          contextWindow: 200_000,
          ...(contextCompactionPercent === undefined ? {} : { contextCompactionPercent }),
          providerEnv: { OPENAI_API_KEY: 'provider-key' },
        }),
      )

      const args = mocks.createClient.mock.calls[0][0].args as string[]
      expect(args).toContain('model_auto_compact_token_limit=140000')
    }
  })

  it.each([
    [30, 60_000],
    [70, 140_000],
    [80, 160_000],
    [90, 180_000],
  ])('maps %i%% of a declared 200K window to %i tokens', async (percent, expected) => {
    await createCodexWorkerSession(
      config({
        contextWindow: 200_000,
        contextCompactionPercent: percent,
        providerEnv: { OPENAI_API_KEY: 'provider-key' },
      }),
    )

    const args = mocks.createClient.mock.calls[0][0].args as string[]
    expect(args).toContain(`model_auto_compact_token_limit=${expected}`)
  })

  it('floors fractional token limits', async () => {
    await createCodexWorkerSession(
      config({
        contextWindow: 123_457,
        contextCompactionPercent: 70,
        providerEnv: { OPENAI_API_KEY: 'provider-key' },
      }),
    )

    const args = mocks.createClient.mock.calls[0][0].args as string[]
    expect(args).toContain('model_auto_compact_token_limit=86419')
  })

  it('does not derive a compaction window from the bundled catalog without a declared window', async () => {
    mocks.getBundledModel.mockResolvedValue({
      slug: 'gpt-5.6-terra',
      context_window: 272_000,
      max_context_window: 272_000,
      effective_context_window_percent: 95,
    })

    await createCodexWorkerSession(
      config({
        contextCompactionPercent: 80,
        providerEnv: { OPENAI_API_KEY: 'provider-key', OPENAI_MODEL: 'gpt-5.6-terra' },
      }),
    )

    const args = mocks.createClient.mock.calls[0][0].args as string[]
    expect(args.some((arg) => arg.startsWith('model_auto_compact_token_limit='))).toBe(false)
  })

  it('does not fabricate an auto-compaction threshold without a declared window', async () => {
    await createCodexWorkerSession(config({ contextCompactionPercent: 80 }))

    const args = mocks.createClient.mock.calls[0][0].args as string[]
    expect(args.some((arg) => arg.startsWith('model_auto_compact_token_limit='))).toBe(false)
    expect(args.some((arg) => arg === 'model_context_window=256000')).toBe(false)
  })

  it('preserves bundled fields while expanding only context-window fields', async () => {
    const bundled = {
      slug: 'gpt-5.6-terra',
      display_name: 'GPT-5.6-Terra',
      context_window: 272000,
      max_context_window: 272000,
      effective_context_window_percent: 95,
      input_modalities: ['text', 'image'],
      model_messages: { instructions_template: 'preserve me' },
      supports_parallel_tool_calls: true,
    }
    mocks.getBundledModel.mockResolvedValue(bundled)

    await createCodexWorkerSession(
      config({
        providerEnv: {
          OPENAI_API_KEY: 'provider-key',
          OPENAI_MODEL: 'gpt-5.6-terra',
          OPENAI_MODEL_CONTEXT_WINDOW: '1050000',
        },
      }),
    )

    const args = mocks.createClient.mock.calls[0][0].args as string[]
    const catalogArg = args.find((arg) => arg.startsWith('model_catalog_json='))
    const catalogPath = JSON.parse(catalogArg!.slice('model_catalog_json='.length))
    expect(JSON.parse(readFileSync(catalogPath, 'utf8')).models).toEqual([
      { ...bundled, context_window: 1050000, max_context_window: 1050000 },
    ])
  })

  it('fails before spawning when a required bundled catalog cannot be loaded', async () => {
    const cause = new Error('catalog command failed')
    mocks.getBundledModel.mockRejectedValue(cause)

    const error = await createCodexWorkerSession(
      config({
        providerEnv: {
          OPENAI_API_KEY: 'provider-key',
          OPENAI_MODEL: 'gpt-5.6-terra',
          OPENAI_MODEL_CONTEXT_WINDOW: '1050000',
        },
      }),
    ).catch((caught) => caught)

    expect(error).toMatchObject({
      message: expect.stringContaining(
        'failed to load bundled catalog for provider provider-a, model gpt-5.6-terra',
      ),
      cause,
    })
    expect(mocks.createClient).not.toHaveBeenCalled()
  })

  it('requires modelProviderId when a provider-specific catalog is needed', async () => {
    await expect(createCodexWorkerSession(config({ modelProviderId: undefined }))).rejects.toThrow(
      'modelProviderId is required when configuring a model catalog',
    )
    expect(mocks.createClient).not.toHaveBeenCalled()
  })

  it('resumes directly in the Worker and classifies only a missing rollout as replaceable', async () => {
    mocks.threadResume.mockRejectedValue(
      new Error('no rollout found for thread id thread-existing'),
    )

    const error = await createCodexWorkerSession(
      config({ runtimeSessionId: 'thread-existing' }),
    ).catch((caught) => caught)

    expect(error).toBeInstanceOf(RuntimeWorkerResumeInvalidError)
    expect((error as RuntimeWorkerResumeInvalidError).reason).toBe('not_found')
    expect(mocks.threadStart).not.toHaveBeenCalled()
    expect(mocks.close).toHaveBeenCalledOnce()
  })

  it('passes the session system prompt when resuming a thread', async () => {
    await createCodexWorkerSession(
      config({ runtimeSessionId: 'thread-existing', systemPrompt: 'current session instructions' }),
    )

    expect(mocks.threadResume).toHaveBeenCalledWith({
      threadId: 'thread-existing',
      cwd: '/workspace/a',
      approvalPolicy: 'never',
      sandbox: 'danger-full-access',
      persistExtendedHistory: false,
      model: 'external-model',
      developerInstructions: 'current session instructions',
    })
  })

  it.each([undefined, '  '])(
    'does not send empty developer instructions when resuming a thread',
    async (systemPrompt) => {
      await createCodexWorkerSession(config({ runtimeSessionId: 'thread-existing', systemPrompt }))

      expect(mocks.threadResume).toHaveBeenCalledWith(
        expect.not.objectContaining({ developerInstructions: expect.anything() }),
      )
    },
  )

  it.each([
    ['thread thread-existing is corrupt', 'corrupt'],
    ['rollout thread-existing is incompatible with this app-server', 'incompatible'],
  ] as const)('classifies an explicit matching resume failure: %s', async (message, reason) => {
    mocks.threadResume.mockRejectedValue(new Error(message))

    const error = await createCodexWorkerSession(
      config({ runtimeSessionId: 'thread-existing' }),
    ).catch((caught) => caught)

    expect(error).toBeInstanceOf(RuntimeWorkerResumeInvalidError)
    expect((error as RuntimeWorkerResumeInvalidError).reason).toBe(reason)
  })

  it('keeps authentication and unknown resume failures fatal', async () => {
    const authError = new Error('401 authentication failed')
    mocks.threadResume.mockRejectedValue(authError)

    await expect(
      createCodexWorkerSession(config({ runtimeSessionId: 'thread-existing' })),
    ).rejects.toBe(authError)
    expect(mocks.close).toHaveBeenCalledOnce()
  })

  it('keeps an unrelated corrupt catalog failure fatal', async () => {
    const catalogError = new Error('provider model catalog is corrupt')
    mocks.threadResume.mockRejectedValue(catalogError)

    await expect(
      createCodexWorkerSession(config({ runtimeSessionId: 'thread-existing' })),
    ).rejects.toBe(catalogError)
  })

  it('buffers and persists early notifications in arrival order exactly once', async () => {
    mocks.threadStart.mockImplementation(async () => {
      fireNotification('thread/status', { threadId: 'thread-new', status: 'active' })
      fireNotification('thread/started', { threadId: 'thread-new' })
      return { thread: { id: 'thread-new' } }
    })

    const outputs = await collectOutputs(await createCodexWorkerSession(config()))
    expect(
      outputs
        .map((output) => output.raw?.method)
        .filter((method): method is string => method?.startsWith('thread/') === true),
    ).toEqual(['thread/status', 'thread/started'])
  })

  it('rejects and persists a server request emitted while starting the thread', async () => {
    const respond = vi.fn().mockResolvedValue(undefined)
    const respondError = vi.fn().mockResolvedValue(undefined)
    mocks.threadStart.mockImplementation(async () => {
      fireRequest({
        id: 7,
        method: 'item/commandExecution/requestApproval',
        params: { threadId: 'thread-new', command: 'rm -f marker' },
        respond,
        respondError,
      })
      await vi.waitFor(() => expect(respond).toHaveBeenCalledWith({ decision: 'decline' }))
      return { thread: { id: 'thread-new' } }
    })

    const outputs = await collectOutputs(await createCodexWorkerSession(config()))
    expect(respondError).not.toHaveBeenCalled()
    expect(
      outputs
        .filter((output) => output.raw?.type?.startsWith('server_request'))
        .map((output) => output.raw?.type),
    ).toEqual(['server_request', 'server_request_response'])
  })

  it('persists app-server stderr as session output', async () => {
    const session = await createCodexWorkerSession(config())
    const stderr = mocks.createClient.mock.calls[0][0].stderr as { write(chunk: string): boolean }
    const output = session.messages().next()

    stderr.write('app-server diagnostic\n')

    await expect(output).resolves.toMatchObject({
      value: {
        raw: { source: 'codex-stderr', message: 'app-server diagnostic' },
        rawContentType: 'stderr',
      },
    })
    await session.close()
  })

  it('unsubscribes notification and request listeners before startup cleanup', async () => {
    mocks.threadStart.mockRejectedValue(new Error('start boom'))

    await expect(createCodexWorkerSession(config())).rejects.toThrow('start boom')

    expect(mocks.unsubscribe).toHaveBeenCalledTimes(2)
    expect(mocks.close).toHaveBeenCalledOnce()
  })
})
