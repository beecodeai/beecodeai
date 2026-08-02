import type { Options, Query } from '@anthropic-ai/claude-agent-sdk'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { WorkerStartConfig } from '../../../src/runtime/worker/worker-protocol'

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
  findClaudeCodePath: vi.fn().mockResolvedValue(undefined),
}))

import { createClaudeWorkerSession } from '../../../src/runtime/claude/worker-adapter'
import { RuntimeWorkerResumeInvalidError } from '../../../src/runtime/worker/worker-protocol'

function config(overrides: Partial<WorkerStartConfig> = {}): WorkerStartConfig {
  return {
    runtimeType: 'claude',
    sessionId: 'daemon-session',
    taskId: 'task-a',
    agentId: 'agent-a',
    workdir: '/workspace/a',
    messageStorePath: '/messages/a.sqlite',
    runtimeEnv: {
      HOME: '/home/session-a',
      PATH: '/session/bin:/usr/bin',
      MCP_TOOL_SECRET: 'tool-secret-a',
      ANTHROPIC_AUTH_TOKEN: 'ambient-provider-token',
      CLAUDE_CODE_OAUTH_TOKEN: 'ambient-oauth-token',
      BEECODEAI_AGENT_ID: 'agent-a',
      BEECODEAI_TASK_ID: 'task-a',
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

describe('createClaudeWorkerSession', () => {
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

    expect(session.runtimeSessionId).toBe('daemon-session')
    expect(mocks.capturedOptions).toMatchObject({
      cwd: '/workspace/a',
      sessionId: 'daemon-session',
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
      BEECODEAI_AGENT_ID: 'agent-a',
      BEECODEAI_TASK_ID: 'task-a',
    })
    expect(mocks.capturedOptions?.env?.PATH).toContain('/session/bin:/usr/bin')
    expect(mocks.capturedOptions?.env).not.toHaveProperty('ANTHROPIC_AUTH_TOKEN')
    expect(mocks.capturedOptions?.env).not.toHaveProperty('CLAUDE_CODE_OAUTH_TOKEN')
    expect((mocks.capturedOptions?.settings as { env: Record<string, string> }).env).toMatchObject({
      ANTHROPIC_BASE_URL: 'https://provider-a.test',
      ANTHROPIC_AUTH_TOKEN: 'session-token-a',
      ANTHROPIC_MODEL: 'claude-a',
    })
    expect(mocks.capturedOptions?.spawnClaudeCodeProcess).toBeUndefined()
  })

  it('wires the image-read guard into the Worker Query hooks', async () => {
    await createClaudeWorkerSession(
      config({
        providerEnv: {
          ANTHROPIC_BASE_URL: 'https://provider-a.test',
          ANTHROPIC_AUTH_TOKEN: 'session-token-a',
          ANTHROPIC_MODEL: 'deepseek-v4-pro[1m]',
        },
      }),
    )

    const matcher = mocks.capturedOptions?.hooks?.PreToolUse?.[0]
    expect(matcher?.matcher).toBe('Read')
    const result = await matcher!.hooks[0](
      {
        hook_event_name: 'PreToolUse',
        session_id: 'daemon-session',
        transcript_path: '/tmp/transcript.jsonl',
        cwd: '/workspace/a',
        permission_mode: 'bypassPermissions',
        tool_name: 'Read',
        tool_input: { file_path: '/workspace/a/blocked.png' },
      },
      'tool-use-id',
      { signal: new AbortController().signal },
    )

    expect(result).toMatchObject({
      hookSpecificOutput: {
        hookEventName: 'PreToolUse',
        permissionDecision: 'deny',
      },
    })
  })

  it.each([
    ['not_found', 'No conversation found with session ID: runtime-old'],
    ['corrupt', 'Session runtime-old is corrupt'],
    ['incompatible', 'Session runtime-old is incompatible with this version'],
  ] as const)('maps only an exact %s resume startup signal to resume-invalid', async (reason, message) => {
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
  })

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
})
