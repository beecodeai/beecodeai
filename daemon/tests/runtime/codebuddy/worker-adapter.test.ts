import { describe, expect, it, vi } from 'vitest'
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
})
