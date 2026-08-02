import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { WorkerStartConfig } from '../../../src/runtime/worker/worker-protocol'

const { mockQuery } = vi.hoisted(() => ({ mockQuery: vi.fn() }))

vi.mock('@tencent-ai/agent-sdk', () => ({ query: mockQuery }))

import { createCodeBuddyWorkerSession } from '../../../src/runtime/codebuddy/worker-adapter'

const config: WorkerStartConfig = {
  runtimeType: 'codebuddy',
  sessionId: 'codebuddy-daemon-id',
  taskId: 'task-a',
  agentId: 'agent-a',
  workdir: '/workspace/a',
  messageStorePath: '/messages/a.sqlite',
  runtimeEnv: {
    PATH: '/managed/bin',
    BEECODEAI_AGENT_ID: 'agent-a',
    BEECODEAI_TASK_ID: 'task-a',
  },
  providerEnv: {
    CODEBUDDY_API_KEY: 'key-a',
    CODEBUDDY_BASE_URL: 'https://provider-a.test/v1',
    CODEBUDDY_MODEL: 'model-a[128k]',
  },
  systemPrompt: 'system-a',
}

function queryStub() {
  return {
    connect: vi.fn().mockResolvedValue(undefined),
    streamInput: vi.fn().mockResolvedValue(undefined),
    interrupt: vi.fn().mockResolvedValue(undefined),
    return: vi.fn().mockResolvedValue({ done: true, value: undefined }),
    cleanup: vi.fn().mockResolvedValue(undefined),
    async *[Symbol.asyncIterator]() {},
  }
}

describe('createCodeBuddyWorkerSession', () => {
  beforeEach(() => vi.clearAllMocks())

  it('keeps self-configured provider credentials and session identity inside the Worker Query options', async () => {
    mockQuery.mockReturnValue(queryStub())

    const session = await createCodeBuddyWorkerSession(config)
    await session.prompt({ text: 'hello' })

    expect(mockQuery).toHaveBeenCalledWith({
      prompt: 'hello',
      options: expect.objectContaining({
        cwd: '/workspace/a',
        model: 'model-a',
        sessionId: 'codebuddy-daemon-id',
        permissionMode: 'bypassPermissions',
        maxTurns: 500,
        systemPrompt: { append: 'system-a' },
        env: expect.objectContaining({
          PATH: '/managed/bin',
          BEECODEAI_AGENT_ID: 'agent-a',
          BEECODEAI_TASK_ID: 'task-a',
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
      BEECODEAI_AGENT_ID: 'agent-a',
      BEECODEAI_TASK_ID: 'task-a',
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
    await session.close()
  })

  it('does not leak PATH, identity, or provider settings between Worker sessions', async () => {
    mockQuery.mockReturnValue(queryStub())
    const sessionA = await createCodeBuddyWorkerSession(config)
    await sessionA.prompt({ text: 'a' })
    const sessionB = await createCodeBuddyWorkerSession({
      ...config,
      sessionId: 'codebuddy-daemon-id-b',
      taskId: 'task-b',
      agentId: 'agent-b',
      runtimeEnv: {
        PATH: '/managed/bin-b',
        BEECODEAI_AGENT_ID: 'agent-b',
        BEECODEAI_TASK_ID: 'task-b',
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
    expect(optionsA.env.BEECODEAI_AGENT_ID).toBe('agent-a')
    expect(JSON.parse(optionsA.extraArgs.settings).env).toMatchObject({
      CODEBUDDY_API_KEY: 'key-a',
      CODEBUDDY_BASE_URL: 'https://provider-a.test/v1',
    })
    expect(optionsB.env.PATH).toBe('/managed/bin-b')
    expect(optionsB.env.BEECODEAI_AGENT_ID).toBe('agent-b')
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

  it('does not replace a resumed session after an authentication failure', async () => {
    mockQuery.mockReturnValue({
      ...queryStub(),
      connect: vi.fn().mockRejectedValue(new Error('authentication failed')),
    })

    await expect(
      createCodeBuddyWorkerSession({ ...config, runtimeSessionId: 'codebuddy-native-id' }),
    ).rejects.toThrow('authentication failed')
    expect(mockQuery).toHaveBeenCalledOnce()
  })

  it('keeps an otherwise invalid resume fatal when preflight cleanup fails', async () => {
    const query = {
      ...queryStub(),
      connect: vi.fn().mockRejectedValue(new Error('Session codebuddy-native-id not found')),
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
