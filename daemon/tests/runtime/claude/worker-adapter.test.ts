import type { Options, Query } from '@anthropic-ai/claude-agent-sdk'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { WorkerStartConfig } from '../../../src/runtime/worker/worker-protocol'
import { nextBusinessOutput } from '../../helpers/runtime-signals'

const mocks = vi.hoisted(() => ({
  query: vi.fn(),
  initializationResult: vi.fn(),
  queryReturn: vi.fn(),
  capturedOptions: undefined as Options | undefined,
}))

vi.mock('@anthropic-ai/claude-agent-sdk', () => ({
  query: mocks.query,
}))

vi.mock('../../../src/runtime/claude/path.js', () => ({
  findClaudeCodePath: vi.fn().mockResolvedValue('/usr/bin/claude'),
}))

import { createClaudeWorkerSession } from '../../../src/runtime/claude/worker-adapter'
import { RuntimeWorkerResumeInvalidError } from '../../../src/runtime/worker/worker-protocol'

function config(overrides: Partial<WorkerStartConfig> = {}): WorkerStartConfig {
  return {
    runtimeType: 'claude',
    sessionId: 585616,
    taskId: 1019,
    agentId: 529838,
    workdir: '/workspace/a',
    messageStorePath: '/messages/a.sqlite',
    runtimeEnv: {
      HOME: '/home/session-a',
      PATH: '/session/bin:/usr/bin',
      MCP_TOOL_SECRET: 'tool-secret-a',
      ANTHROPIC_AUTH_TOKEN: 'ambient-provider-token',
      CLAUDE_CODE_OAUTH_TOKEN: 'ambient-oauth-token',
    },
    providerEnv: {
      ANTHROPIC_BASE_URL: 'https://provider-a.test',
      ANTHROPIC_AUTH_TOKEN: 'session-token-a',
      ANTHROPIC_MODEL: 'claude-a',
    },
    systemPrompt: 'session system prompt',
    ...overrides,
  }
}

function mockQuery(): Query {
  const query = {
    initializationResult: mocks.initializationResult,
    return: mocks.queryReturn,
    interrupt: vi.fn(),
    getContextUsage: vi.fn(),
    async *[Symbol.asyncIterator]() {},
  } as unknown as Query
  mocks.query.mockImplementation(({ options }: { options: Options }) => {
    mocks.capturedOptions = options
    return query
  })
  return query
}

function mockQueryWithUsage(usage: Record<string, unknown>): void {
  mocks.query.mockImplementation(({ options }: { options: Options }) => {
    mocks.capturedOptions = options
    return {
      initializationResult: mocks.initializationResult,
      getContextUsage: vi.fn().mockResolvedValue(usage),
      interrupt: vi.fn(),
      return: mocks.queryReturn,
      async *[Symbol.asyncIterator]() {},
    } as unknown as Query
  })
}

describe('createClaudeWorkerSession', () => {
  afterEach(() => {
    mocks.query.mockReset()
  })

  beforeEach(() => {
    vi.clearAllMocks()
    mocks.capturedOptions = undefined
    mocks.initializationResult.mockResolvedValue({})
    mocks.queryReturn.mockResolvedValue({ done: true, value: undefined })
    mockQuery()
  })

  it('waits for real SDK initialization and builds a session-private new-query environment', async () => {
    let resolveInitialization!: () => void
    mocks.initializationResult.mockReturnValue(
      new Promise<void>((resolve) => {
        resolveInitialization = resolve
      }),
    )

    let settled = false
    const creating = createClaudeWorkerSession(config()).finally(() => {
      settled = true
    })
    await Promise.resolve()
    expect(settled).toBe(false)

    resolveInitialization()
    const session = await creating

    expect(session.runtimeSessionId).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i,
    )
    expect(session.runtimeSessionId).not.toBe('daemon-session')
    expect(mocks.capturedOptions).toMatchObject({
      cwd: '/workspace/a',
      sessionId: session.runtimeSessionId,
      permissionMode: 'bypassPermissions',
      allowDangerouslySkipPermissions: true,
      systemPrompt: {
        type: 'preset',
        preset: 'claude_code',
        append: 'session system prompt',
      },
    })
    expect(mocks.capturedOptions?.resume).toBeUndefined()
    expect(mocks.capturedOptions?.env).toMatchObject({
      HOME: '/home/session-a',
      MCP_TOOL_SECRET: 'tool-secret-a',
    })
    expect(mocks.capturedOptions?.env?.PATH).toContain('/session/bin:/usr/bin')
    expect(mocks.capturedOptions?.env).not.toHaveProperty('ANTHROPIC_AUTH_TOKEN')
    expect(mocks.capturedOptions?.env).not.toHaveProperty('CLAUDE_CODE_OAUTH_TOKEN')
    expect(mocks.capturedOptions?.settings).toMatchObject({
      env: {
        ANTHROPIC_BASE_URL: 'https://provider-a.test',
        ANTHROPIC_AUTH_TOKEN: 'session-token-a',
        ANTHROPIC_MODEL: 'claude-a',
      },
    })
    expect(mocks.capturedOptions?.pathToClaudeCodeExecutable).toBe('/usr/bin/claude')
  })

  it('lazily recreates an interrupted Query with a fresh inbox and resume options', async () => {
    let rejectFirst!: (error: unknown) => void
    const firstExit = new Promise<void>((_resolve, reject) => {
      rejectFirst = reject
    })
    const firstQuery = Object.assign(
      (async function* () {
        yield { type: 'assistant', message: { role: 'assistant', content: [] } }
        await firstExit
      })(),
      {
        initializationResult: vi.fn().mockResolvedValue({}),
        interrupt: vi.fn(async () => {
          rejectFirst(new Error('Claude Code returned an error result: interrupted by user'))
        }),
        getContextUsage: vi.fn(),
        return: vi.fn().mockResolvedValue({ done: true, value: undefined }),
      },
    ) as unknown as Query
    const resumedQuery = {
      initializationResult: vi.fn().mockResolvedValue({}),
      return: vi.fn().mockResolvedValue({ done: true, value: undefined }),
      interrupt: vi.fn(),
      getContextUsage: vi.fn(),
      async *[Symbol.asyncIterator]() {},
    } as unknown as Query
    mocks.query.mockReset().mockReturnValueOnce(firstQuery).mockReturnValueOnce(resumedQuery)

    const session = await createClaudeWorkerSession(config())
    await session.prompt({ inputId: crypto.randomUUID(), text: 'run sleep 120' })
    const outputs = session.messages()
    await nextBusinessOutput(outputs)
    await session.interrupt()
    await expect(nextBusinessOutput(outputs)).resolves.toMatchObject({
      value: { raw: { type: 'interrupted' } },
    })

    expect(mocks.query).toHaveBeenCalledOnce()

    await session.prompt({ inputId: crypto.randomUUID(), text: 'second turn' })

    expect(mocks.query).toHaveBeenCalledTimes(2)
    const firstCall = mocks.query.mock.calls[0]?.[0] as { prompt: unknown; options: Options }
    const resumedCall = mocks.query.mock.calls[1]?.[0] as { prompt: unknown; options: Options }
    expect(resumedCall.prompt).not.toBe(firstCall.prompt)
    expect(resumedCall.options.resume).toBe(session.runtimeSessionId)
    expect(resumedCall.options.sessionId).toBeUndefined()
    expect(resumedQuery.initializationResult).toHaveBeenCalledOnce()
  })

  it('keeps the honored 1M suffix and reports the model window', async () => {
    mockQueryWithUsage({
      totalTokens: 150_000,
      maxTokens: 633_000,
      percentage: 23.7,
      rawMaxTokens: 633_000,
      categories: [],
      gridRows: [],
      model: 'glm-5.3-flash[1m]',
    })

    const session = await createClaudeWorkerSession(
      config({
        providerEnv: {
          ANTHROPIC_BASE_URL: 'https://provider-a.test',
          ANTHROPIC_AUTH_TOKEN: 'session-token-a',
          ANTHROPIC_MODEL: 'glm-5.3-flash[1m]',
        },
      }),
    )

    const settings = mocks.capturedOptions?.settings as { env?: Record<string, string> } | undefined
    expect(settings?.env?.ANTHROPIC_MODEL).toBe('glm-5.3-flash[1m]')
    await expect(session.getContextUsage()).resolves.toMatchObject({
      status: 'available',
      usage: { maxTokens: 1_000_000, percentage: 15, model: 'glm-5.3-flash' },
    })
  })

  it.each(['glm-5.3-flash[700k]', 'glm-5.3-flash[2m]'])(
    'falls back to the engine window when Claude Code does not honor the declaration: %s',
    async (rawModel) => {
      mockQueryWithUsage({
        totalTokens: 100_000,
        maxTokens: 200_000,
        percentage: 50,
        rawMaxTokens: 200_000,
        categories: [],
        gridRows: [],
        model: 'glm-5.3-flash',
      })

      const session = await createClaudeWorkerSession(
        config({
          providerEnv: {
            ANTHROPIC_BASE_URL: 'https://provider-a.test',
            ANTHROPIC_AUTH_TOKEN: 'session-token-a',
            ANTHROPIC_MODEL: rawModel,
          },
        }),
      )

      const settings = mocks.capturedOptions?.settings as
        | { env?: Record<string, string> }
        | undefined
      expect(settings?.env?.ANTHROPIC_MODEL).toBe('glm-5.3-flash')
      await expect(session.getContextUsage()).resolves.toMatchObject({
        status: 'available',
        usage: { maxTokens: 200_000, percentage: 50, model: 'glm-5.3-flash' },
      })
    },
  )

  it('does not inject model-name image-read guards', async () => {
    await createClaudeWorkerSession(
      config({
        providerEnv: {
          ANTHROPIC_BASE_URL: 'https://provider-a.test',
          ANTHROPIC_AUTH_TOKEN: 'session-token-a',
          ANTHROPIC_MODEL: 'deepseek-v4-pro[1m]',
        },
      }),
    )

    expect(mocks.capturedOptions?.hooks?.PreToolUse).toBeUndefined()
  })

  it.each([
    ['not_found', 'No conversation found with session ID: runtime-old'],
    ['corrupt', 'Session runtime-old is corrupt'],
    ['incompatible', 'Session runtime-old is incompatible with this version'],
  ] as const)(
    'maps only an exact %s resume startup signal to resume-invalid',
    async (reason, message) => {
      mocks.initializationResult.mockRejectedValue(new Error(message))

      const error = await createClaudeWorkerSession(
        config({ runtimeSessionId: 'runtime-old' }),
      ).catch((caught) => caught)

      expect(error).toBeInstanceOf(RuntimeWorkerResumeInvalidError)
      expect((error as RuntimeWorkerResumeInvalidError).reason).toBe(reason)
      expect(mocks.capturedOptions).toMatchObject({
        resume: 'runtime-old',
      })
      expect(mocks.capturedOptions?.sessionId).toBeUndefined()
      expect(mocks.queryReturn).toHaveBeenCalledOnce()
    },
  )

  it('keeps an unrelated corrupt-session message fatal', async () => {
    const startupError = new Error('MCP session data is corrupt')
    mocks.initializationResult.mockRejectedValue(startupError)

    await expect(
      createClaudeWorkerSession(config({ runtimeSessionId: 'runtime-old' })),
    ).rejects.toBe(startupError)
  })

  it('keeps startup cleanup failure fatal even when the resume signal is replaceable', async () => {
    const startupError = new Error('No conversation found with session ID: runtime-old')
    const cleanupError = new Error('Claude Query cleanup failed')
    mocks.initializationResult.mockRejectedValue(startupError)
    mocks.queryReturn.mockRejectedValue(cleanupError)

    const error = await createClaudeWorkerSession(
      config({ runtimeSessionId: 'runtime-old' }),
    ).catch((caught) => caught)

    expect(error).toBeInstanceOf(AggregateError)
    expect((error as AggregateError).errors).toEqual([startupError, cleanupError])
    expect(error).not.toBeInstanceOf(RuntimeWorkerResumeInvalidError)
  })

  it('keeps authentication and network startup failures fatal', async () => {
    const authError = new Error('401 authentication failed while connecting to provider')
    mocks.initializationResult.mockRejectedValue(authError)

    await expect(
      createClaudeWorkerSession(config({ runtimeSessionId: 'runtime-old' })),
    ).rejects.toBe(authError)
    expect(mocks.queryReturn).toHaveBeenCalledOnce()
  })

  it('rejects an incomplete provider configuration before creating a Query', async () => {
    await expect(
      createClaudeWorkerSession(
        config({
          providerEnv: {
            ANTHROPIC_BASE_URL: 'https://provider-a.test',
            ANTHROPIC_MODEL: 'claude-a',
          },
        }),
      ),
    ).rejects.toThrow('ANTHROPIC_AUTH_TOKEN is required for configured provider')
    expect(mocks.query).not.toHaveBeenCalled()
  })

  it('uses the Runtime default model when the Provider model is omitted', async () => {
    await createClaudeWorkerSession(
      config({
        providerEnv: {
          ANTHROPIC_BASE_URL: 'https://provider-a.test',
          ANTHROPIC_AUTH_TOKEN: 'token-a',
        },
      }),
    )

    expect(mocks.query).toHaveBeenCalledOnce()
  })
})

describe('Claude provider protocol boundary', () => {
  it('rejects OpenAI-only config before SDK query spawn', async () => {
    const error = await createClaudeWorkerSession(
      config({
        providerEnv: {
          OPENAI_BASE_URL: 'http://127.0.0.1:1/v1',
          OPENAI_API_KEY: 'fixed-openai-canary',
          OPENAI_MODEL: 'openai-model',
        },
      }),
    ).catch((caught) => caught)
    expect(error).toBeInstanceOf(Error)
    expect((error as Error).message).toContain('does not support OpenAI-compatible')
    expect(mocks.query).not.toHaveBeenCalled()
  })

  it('rejects mixed Anthropic and OpenAI config before SDK query spawn', async () => {
    const error = await createClaudeWorkerSession(
      config({
        providerEnv: {
          ANTHROPIC_BASE_URL: 'http://127.0.0.1:2',
          ANTHROPIC_AUTH_TOKEN: 'fixed-anthropic-canary',
          ANTHROPIC_MODEL: 'anthropic-model',
          OPENAI_API_KEY: 'fixed-openai-canary',
        },
      }),
    ).catch((caught) => caught)
    expect(error).toBeInstanceOf(Error)
    expect((error as Error).message).toContain('does not support OpenAI-compatible')
    expect(mocks.query).not.toHaveBeenCalled()
  })
})
