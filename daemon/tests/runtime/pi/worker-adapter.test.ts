import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { ResolvedWorkerConfig } from '../../../src/runtime/worker/worker-protocol'

const mocks = vi.hoisted(() => ({
  rpcOptions: undefined as Record<string, unknown> | undefined,
  start: vi.fn(),
  stop: vi.fn(),
  onEvent: vi.fn(),
  prompt: vi.fn(),
  steer: vi.fn(),
  abort: vi.fn(),
  process: { pid: 12345 } as { pid: number } | null,
}))

vi.mock('@earendil-works/pi-coding-agent', () => ({
  RpcClient: vi.fn(function (this: Record<string, unknown>, options: Record<string, unknown>) {
    mocks.rpcOptions = options
    Object.assign(this, {
      start: mocks.start,
      stop: mocks.stop,
      onEvent: mocks.onEvent,
      prompt: mocks.prompt,
      steer: mocks.steer,
      abort: mocks.abort,
      process: mocks.process,
    })
  }),
}))

vi.mock('../../../src/runtime/pi/hooks', () => ({
  buildImageReadGuardExtension: vi.fn(() => ({
    args: ['--extension', '/tmp/image-guard.ts'],
    env: { BEECODEAI_PI_NO_VISION: '1' },
  })),
  cleanupImageGuardExtension: vi.fn(),
}))

vi.mock('../../../src/runtime/pi/config', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../src/runtime/pi/config')>()),
  getPiCliPath: () => '/daemon/node_modules/pi/dist/cli.js',
}))

import {
  classifyPiResumeFailure,
  createPiWorkerSession,
  PiResumeInvalidError,
} from '../../../src/runtime/pi/worker-adapter'

function config(overrides: Partial<ResolvedWorkerConfig> = {}): ResolvedWorkerConfig {
  return {
    sessionId: 's1',
    taskId: 't1',
    agentId: 'a1',
    workdir: '/work',
    messageStorePath: '/messages/s1.sqlite',
    sessionDir: '/sessions/pi',
    provider: 'deepseek',
    modelId: 'deepseek-v4-pro',
    providerEnv: {
      DEEPSEEK_API_KEY: 'secret',
    },
    runtimeEnv: {
      PATH: '/daemon/bin:/usr/bin',
      BEECODEAI_AGENT_ID: 'a1',
      BEECODEAI_TASK_ID: 't1',
    },
    ...overrides,
  }
}

describe('Pi Worker adapter', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.rpcOptions = undefined
    mocks.start.mockResolvedValue(undefined)
    mocks.stop.mockResolvedValue(undefined)
    mocks.onEvent.mockReturnValue(() => undefined)
    mocks.prompt.mockResolvedValue(undefined)
    mocks.steer.mockResolvedValue(undefined)
    mocks.abort.mockResolvedValue(undefined)
    mocks.process = { pid: 12345 }
  })

  it('creates a new Pi session only after Worker bootstrap materializes its full config', async () => {
    const session = await createPiWorkerSession(config({ systemPrompt: 'system prompt' }))

    expect(session.runtimeSessionId).toBe('s1')
    expect(mocks.rpcOptions).toMatchObject({
      cliPath: '/daemon/node_modules/pi/dist/cli.js',
      cwd: '/work',
      provider: 'deepseek',
      model: 'deepseek-v4-pro',
    })
    expect(mocks.rpcOptions?.args).toEqual([
      '--session-id',
      's1',
      '--session-dir',
      '/sessions/pi',
      '--append-system-prompt',
      'system prompt',
      '--extension',
      '/tmp/image-guard.ts',
    ])
    expect(mocks.rpcOptions?.env).toMatchObject({
      PATH: '/daemon/bin:/usr/bin',
      DEEPSEEK_API_KEY: 'secret',
      BEECODEAI_AGENT_ID: 'a1',
      BEECODEAI_TASK_ID: 't1',
      BEECODEAI_PI_NO_VISION: '1',
    })
    await session.close()
  })

  it('overlays provider credentials onto the finalized session environment', async () => {
    const session = await createPiWorkerSession(
      config({
        providerEnv: {
          ANTHROPIC_API_KEY: 'provider-secret',
          ANTHROPIC_BASE_URL: 'https://provider.example',
        },
      }),
    )

    expect(mocks.rpcOptions?.env).toMatchObject({
      PATH: '/daemon/bin:/usr/bin',
      BEECODEAI_AGENT_ID: 'a1',
      ANTHROPIC_API_KEY: 'provider-secret',
      ANTHROPIC_BASE_URL: 'https://provider.example',
      BEECODEAI_PI_NO_VISION: '1',
    })
    await session.close()
  })

  it('passes an existing runtimeSessionId directly to Pi resume', async () => {
    const session = await createPiWorkerSession(config({ runtimeSessionId: 'pi-existing' }))

    expect(session.runtimeSessionId).toBe('pi-existing')
    expect(mocks.rpcOptions?.args).toEqual(
      expect.arrayContaining(['--session', 'pi-existing', '--session-dir', '/sessions/pi']),
    )
    expect(mocks.rpcOptions?.args).not.toContain('--session-id')
    await session.close()
  })

  it('stops an incomplete Pi client that starts without exposing a PID', async () => {
    mocks.process = null

    await expect(createPiWorkerSession(config())).rejects.toThrow('without a PID')
    expect(mocks.stop).toHaveBeenCalledOnce()
  })

  it('returns resume-invalid only for a classified persisted-session failure', async () => {
    mocks.start.mockRejectedValueOnce(new Error("No session found matching 'pi-missing'"))

    const error = await createPiWorkerSession(config({ runtimeSessionId: 'pi-missing' })).catch(
      (cause: unknown) => cause,
    )
    expect(error).toBeInstanceOf(PiResumeInvalidError)
    expect((error as PiResumeInvalidError).reason).toBe('not_found')
  })

  it('keeps provider/auth/network startup failures fatal', async () => {
    mocks.start.mockRejectedValueOnce(new Error('401 unauthorized API key'))

    await expect(
      createPiWorkerSession(config({ runtimeSessionId: 'pi-existing' })),
    ).rejects.toThrow('401 unauthorized API key')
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
