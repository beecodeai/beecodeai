import { rmSync } from 'node:fs'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  RuntimeWorkerResumeInvalidError,
  type WorkerStartConfig,
} from '../../../src/runtime/worker/worker-protocol'

const { mockQuery } = vi.hoisted(() => ({ mockQuery: vi.fn() }))

vi.mock('@tencent-ai/agent-sdk', () => ({ query: mockQuery }))

import { createCodeBuddyWorkerSession } from '../../../src/runtime/codebuddy/worker-adapter'

const sessionRoot = `${process.cwd()}/tmp/codebuddy-test`
const config: WorkerStartConfig = {
  runtimeType: 'codebuddy',
  sessionId: 138811,
  taskId: 1019,
  agentId: 529838,
  workdir: '/workspace/a',
  messageStorePath: '/messages/a.sqlite',
  sessionDir: `${sessionRoot}/138811`,
  runtimeExecutable: '/home/user/.local/bin/codebuddy',
  runtimeEnv: {
    PATH: '/managed/bin',
  },
  providerEnv: {
    CODEBUDDY_API_KEY: 'key-a',
    CODEBUDDY_BASE_URL: 'https://provider-a.test/v1',
    CODEBUDDY_MODEL: 'model-a[128k]',
  },
  systemPrompt: 'system-a',
}

function queryStub() {
  const iterator = vi.fn(async function* () {})
  return {
    connect: vi.fn().mockResolvedValue(undefined),
    streamInput: vi.fn().mockResolvedValue(undefined),
    interrupt: vi.fn().mockResolvedValue(undefined),
    return: vi.fn().mockResolvedValue({ done: true, value: undefined }),
    cleanup: vi.fn().mockResolvedValue(undefined),
    [Symbol.asyncIterator]: iterator,
  }
}

describe('createCodeBuddyWorkerSession', () => {
  beforeEach(() => vi.clearAllMocks())
  afterEach(() => rmSync(sessionRoot, { recursive: true, force: true }))

  it('requires the Daemon-resolved executable instead of discovering it in the Worker', async () => {
    await expect(
      createCodeBuddyWorkerSession({ ...config, runtimeExecutable: undefined }),
    ).rejects.toThrow('CodeBuddy Worker start config is missing runtimeExecutable')
  })

  it('keeps self-configured provider credentials inside the Worker Query options', async () => {
    mockQuery.mockReturnValue(queryStub())

    const session = await createCodeBuddyWorkerSession(config)
    await session.prompt({ text: 'hello' })

    expect(mockQuery).toHaveBeenCalledWith({
      prompt: 'hello',
      options: expect.objectContaining({
        cwd: '/workspace/a',
        pathToCodebuddyCode: `${process.cwd()}/tmp/codebuddy-test/138811/codebuddy.exe`,
        model: 'model-a',
        sessionId: expect.any(String),
        permissionMode: 'bypassPermissions',
        maxTurns: 500,
        systemPrompt: { append: 'system-a' },
        env: expect.objectContaining({
          PATH: '/managed/bin',
        }),
        extraArgs: expect.objectContaining({
          settings: expect.stringContaining('CODEBUDDY_API_KEY'),
        }),
      }),
    })
    const options = mockQuery.mock.calls[0][0].options as {
      extraArgs: { settings: string }
      env: Record<string, string>
    }
    expect(JSON.parse(options.extraArgs.settings).env).toMatchObject({
      CODEBUDDY_API_KEY: 'key-a',
      CODEBUDDY_BASE_URL: 'https://provider-a.test/v1',
      PATH: '/managed/bin',
    })
    await session.close()
  })

  it('keeps builtin login sessions free of provider settings and credentials', async () => {
    mockQuery.mockReturnValue(queryStub())

    const session = await createCodeBuddyWorkerSession({
      ...config,
      runtimeEnv: {
        ...config.runtimeEnv,
        CODEBUDDY_API_KEY: 'daemon-codebuddy-key',
        CODEBUDDY_BASE_URL: 'https://daemon-codebuddy.test/v1',
        CODEBUDDY_MODEL: 'daemon-codebuddy-model',
        OPENAI_API_KEY: 'daemon-openai-key',
        OPENAI_BASE_URL: 'https://daemon-openai.test/v1',
        OPENAI_MODEL: 'daemon-openai-model',
        MCP_SERVER_API_KEY: 'mcp-tool-key',
        INTERNAL_TOOL_ENDPOINT: 'http://tool.internal',
        CUSTOM_MODEL_CONFIG: 'tool-model-config',
        CODEBUDDY_INTERNET_ENVIRONMENT: 'intranet',
      },
      providerEnv: { CODEBUDDY_MODEL: 'builtin-model' },
    })
    await session.prompt({ text: 'builtin hello' })

    const options = mockQuery.mock.calls[0][0].options as {
      extraArgs?: unknown
      env: Record<string, string>
    }
    expect(options.extraArgs).toBeUndefined()
    for (const key of [
      'CODEBUDDY_API_KEY',
      'CODEBUDDY_BASE_URL',
      'CODEBUDDY_MODEL',
      'OPENAI_API_KEY',
      'OPENAI_BASE_URL',
      'OPENAI_MODEL',
    ]) {
      expect(options.env).not.toHaveProperty(key)
    }
    expect(options.env).toMatchObject({
      MCP_SERVER_API_KEY: 'mcp-tool-key',
      INTERNAL_TOOL_ENDPOINT: 'http://tool.internal',
      CUSTOM_MODEL_CONFIG: 'tool-model-config',
      CODEBUDDY_INTERNET_ENVIRONMENT: 'intranet',
    })
    await session.close()
  })

  it('does not leak PATH or provider settings between Worker sessions', async () => {
    mockQuery.mockReturnValue(queryStub())
    const sessionA = await createCodeBuddyWorkerSession(config)
    await sessionA.prompt({ text: 'a' })
    const sessionB = await createCodeBuddyWorkerSession({
      ...config,
      sessionId: 239891,
      taskId: 1020,
      agentId: 346360,
      runtimeEnv: {
        PATH: '/managed/bin-b',
        OPENAI_API_KEY: 'daemon-openai-key',
        OPENAI_BASE_URL: 'https://daemon-openai.test/v1',
      },
      providerEnv: {
        CODEBUDDY_API_KEY: 'key-b',
        CODEBUDDY_BASE_URL: 'https://provider-b.test/v1',
        CODEBUDDY_MODEL: 'model-b',
      },
    })
    await sessionB.prompt({ text: 'b' })

    const optionsA = mockQuery.mock.calls[0][0].options as {
      env: Record<string, string>
      extraArgs: { settings: string }
    }
    const optionsB = mockQuery.mock.calls[1][0].options as {
      env: Record<string, string>
      extraArgs: { settings: string }
    }
    expect(optionsA.env.PATH).toBe('/managed/bin')
    expect(optionsA.env.BEECODEAI_AGENT_ID).toBeUndefined()
    expect(JSON.parse(optionsA.extraArgs.settings).env).toMatchObject({
      CODEBUDDY_API_KEY: 'key-a',
      CODEBUDDY_BASE_URL: 'https://provider-a.test/v1',
    })
    expect(optionsB.env.PATH).toBe('/managed/bin-b')
    expect(optionsB.env.BEECODEAI_AGENT_ID).toBeUndefined()
    expect(JSON.parse(optionsB.extraArgs.settings).env).toMatchObject({
      CODEBUDDY_API_KEY: 'key-b',
      CODEBUDDY_BASE_URL: 'https://provider-b.test/v1',
    })
    expect(optionsB.env).not.toHaveProperty('OPENAI_API_KEY')
    expect(optionsB.env).not.toHaveProperty('OPENAI_BASE_URL')
    expect(JSON.parse(optionsB.extraArgs.settings).env).not.toHaveProperty('OPENAI_API_KEY')
    expect(JSON.parse(optionsB.extraArgs.settings).env).not.toHaveProperty('OPENAI_BASE_URL')
    await sessionA.close()
    await sessionB.close()
  })

  it('uses the persisted runtime session ID for the first resumed turn', async () => {
    mockQuery.mockReturnValue(queryStub())

    const session = await createCodeBuddyWorkerSession({
      ...config,
      runtimeSessionId: 'codebuddy-native-id',
    })
    await session.prompt({ text: 'resume hello' })

    expect(mockQuery).toHaveBeenCalledWith(
      expect.objectContaining({
        options: expect.objectContaining({ resume: 'codebuddy-native-id' }),
      }),
    )
    expect(session.runtimeSessionId).toBe('codebuddy-native-id')
    await session.close()
  })

  it.each([
    ['Session codebuddy-native-id not found', 'not_found'],
    ['Session corrupt', 'corrupt'],
    ['Session codebuddy-native-id is incompatible', 'incompatible'],
  ] as const)('classifies %s as a resumable history failure', async (message, reason) => {
    const preflight = {
      ...queryStub(),
      [Symbol.asyncIterator]: vi.fn(async function* () {
        yield { type: 'system' } as never
        throw new Error(message)
      }),
    }
    mockQuery.mockReturnValue(preflight)

    const error = await createCodeBuddyWorkerSession({
      ...config,
      runtimeSessionId: 'codebuddy-native-id',
    }).catch((caught: unknown) => caught)

    expect(error).toBeInstanceOf(RuntimeWorkerResumeInvalidError)
    expect((error as RuntimeWorkerResumeInvalidError).reason).toBe(reason)
    expect(preflight.connect).not.toHaveBeenCalled()
    expect(mockQuery.mock.calls[0][0].prompt).toBeUndefined()
    expect(preflight[Symbol.asyncIterator]).toHaveBeenCalledOnce()
    expect(preflight.streamInput).not.toHaveBeenCalled()
    expect(preflight.return).toHaveBeenCalledOnce()
    expect(preflight.cleanup).toHaveBeenCalledOnce()
    expect(preflight.return.mock.invocationCallOrder[0]).toBeLessThan(
      preflight.cleanup.mock.invocationCallOrder[0],
    )
    expect(mockQuery).toHaveBeenCalledOnce()
  })

  it('cleans a successful preflight before constructing the first resumed turn', async () => {
    const events: string[] = []
    const preflight = {
      ...queryStub(),
      [Symbol.asyncIterator]: vi.fn(async function* () {
        events.push('preflight history')
        yield { type: 'result' } as never
      }),
      return: vi.fn(async () => events.push('preflight return')),
      cleanup: vi.fn(async () => events.push('preflight cleanup')),
    }
    const resumedTurn = {
      ...queryStub(),
      connect: vi.fn(async () => events.push('turn connect')),
    }
    mockQuery.mockReturnValueOnce(preflight).mockReturnValueOnce(resumedTurn)

    const session = await createCodeBuddyWorkerSession({
      ...config,
      runtimeSessionId: 'codebuddy-native-id',
    })

    expect(events).toEqual(['preflight history', 'preflight return', 'preflight cleanup'])
    expect(mockQuery).toHaveBeenCalledOnce()
    expect(mockQuery.mock.calls[0][0].prompt).toBeUndefined()
    await session.prompt({ text: 'resume hello' })
    expect(mockQuery).toHaveBeenCalledTimes(2)
    expect(events).toEqual([
      'preflight history',
      'preflight return',
      'preflight cleanup',
      'turn connect',
    ])
    expect(resumedTurn.streamInput).toHaveBeenCalledOnce()
    expect(mockQuery.mock.calls[1][0]).toEqual({
      prompt: 'resume hello',
      options: expect.objectContaining({ resume: 'codebuddy-native-id' }),
    })
    await session.close()
  })

  it.each([
    'authentication failed',
    'network request failed',
    'HTTP 503',
    'Session another-native-id not found',
  ])('keeps %s fatal instead of replacing the session', async (message) => {
    const failure = new Error(message)
    const preflight = {
      ...queryStub(),
      [Symbol.asyncIterator]: vi.fn(async function* () {
        yield { type: 'system' } as never
        throw failure
      }),
    }
    mockQuery.mockReturnValue(preflight)

    await expect(
      createCodeBuddyWorkerSession({ ...config, runtimeSessionId: 'codebuddy-native-id' }),
    ).rejects.toBe(failure)
    expect(preflight.return).toHaveBeenCalledOnce()
    expect(preflight.cleanup).toHaveBeenCalledOnce()
    expect(mockQuery).toHaveBeenCalledOnce()
  })

  it('keeps an otherwise invalid resume fatal when preflight cleanup fails', async () => {
    const query = {
      ...queryStub(),
      [Symbol.asyncIterator]: vi.fn(async function* () {
        yield { type: 'system' } as never
        throw new Error('Session codebuddy-native-id not found')
      }),
      cleanup: vi.fn().mockRejectedValue(new Error('session lock cleanup failed')),
    }
    mockQuery.mockReturnValue(query)

    await expect(
      createCodeBuddyWorkerSession({ ...config, runtimeSessionId: 'codebuddy-native-id' }),
    ).rejects.toThrow('CodeBuddy resume preflight cleanup failed')
    expect(query.return).toHaveBeenCalledOnce()
    expect(query.cleanup).toHaveBeenCalledOnce()
    expect(mockQuery).toHaveBeenCalledOnce()
  })
})
