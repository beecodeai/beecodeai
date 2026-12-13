import { EventEmitter } from 'node:events'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import {
  classifyKimiResumeFailure,
  createKimiWorkerSession,
  mapKimiProviderEnv,
} from '../../../src/runtime/kimicode/worker-adapter'
import type { WorkerStartConfig } from '../../../src/runtime/worker/worker-protocol'

const { mockCreateKimiConnection, mockResolveExternalProduct } = vi.hoisted(() => ({
  mockCreateKimiConnection: vi.fn(),
  mockResolveExternalProduct: vi.fn(),
}))

vi.mock('../../../src/runtime/kimicode/client-connection', () => ({
  createKimiConnection: mockCreateKimiConnection,
}))
vi.mock('../../../src/runtime/external-product', () => ({
  resolveSessionStartupProduct: mockResolveExternalProduct,
}))

const config = {
  runtimeType: 'kimicode',
  sessionId: 43113,
  taskId: 43113,
  agentId: 53,
  workdir: '/workspace/kimi',
  messageStorePath: '/messages/kimi.sqlite',
  runtimeEnv: { PATH: '/session/bin:/usr/bin' },
  providerEnv: {
    OPENAI_API_KEY: 'secret',
    OPENAI_BASE_URL: 'https://provider.example/v1',
    OPENAI_MODEL: 'model-a[128k]',
  },
  systemPrompt: 'system-a',
} as unknown as WorkerStartConfig

function connection() {
  const proc = new EventEmitter() as EventEmitter & {
    exitCode: number | null
    signalCode: NodeJS.Signals | null
    stdin: { destroy: ReturnType<typeof vi.fn> }
    kill: ReturnType<typeof vi.fn>
  }
  proc.exitCode = null
  proc.signalCode = null
  proc.stdin = { destroy: vi.fn() }
  proc.kill = vi.fn(() => {
    proc.exitCode = 0
    proc.emit('exit', 0, null)
    return true
  })
  return {
    conn: {
      newSession: vi.fn().mockResolvedValue({ sessionId: 'kimi-native-id' }),
      resumeSession: vi.fn().mockResolvedValue(undefined),
      setSessionMode: vi.fn().mockResolvedValue(undefined),
    },
    proc,
    onUpdate: vi.fn(),
  }
}

describe('createKimiWorkerSession', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mockResolveExternalProduct.mockResolvedValue({
      executable: '/home/user/.kimi-code/bin/kimi',
      version: '0.39.1',
    })
    mockCreateKimiConnection.mockResolvedValue(connection())
  })

  it('spawns the resolved official CLI with process-only provider environment', async () => {
    const fixture = connection()
    mockCreateKimiConnection.mockResolvedValue(fixture)
    const before = process.env.KIMI_MODEL_API_KEY

    const session = await createKimiWorkerSession(config)

    expect(mockCreateKimiConnection).toHaveBeenCalledWith(
      {
        PATH: '/session/bin:/usr/bin',
        KIMI_MODEL_PROVIDER_TYPE: 'openai',
        KIMI_MODEL_API_KEY: 'secret',
        KIMI_MODEL_BASE_URL: 'https://provider.example/v1',
        KIMI_MODEL_NAME: 'model-a',
        KIMI_MODEL_MAX_CONTEXT_SIZE: '128000',
        KIMI_MODEL_MAX_OUTPUT_SIZE: '65536',
      },
      '/workspace/kimi',
      '/home/user/.kimi-code/bin/kimi',
    )
    expect(process.env.KIMI_MODEL_API_KEY).toBe(before)
    expect(fixture.conn.newSession).toHaveBeenCalledWith({
      cwd: '/workspace/kimi',
      mcpServers: [],
    })
    expect(fixture.conn.setSessionMode).toHaveBeenCalledWith({
      sessionId: 'kimi-native-id',
      modeId: 'yolo',
    })
    expect(session.runtimeSessionId).toBe('kimi-native-id')
  })

  it('passes the reasoning effort as Kimi thinking effort env', async () => {
    await createKimiWorkerSession({ ...config, reasoningEffort: 'high' })

    expect(mockCreateKimiConnection).toHaveBeenCalledWith(
      expect.objectContaining({ KIMI_MODEL_THINKING_EFFORT: 'high' }),
      '/workspace/kimi',
      '/home/user/.kimi-code/bin/kimi',
    )
  })

  it('omits the thinking effort env when none is configured', async () => {
    await createKimiWorkerSession(config)

    const env = mockCreateKimiConnection.mock.calls[0]?.[0] as Record<string, string>
    expect(env).not.toHaveProperty('KIMI_MODEL_THINKING_EFFORT')
  })

  it('applies the thinking effort env in builtin mode too', async () => {
    await createKimiWorkerSession({ ...config, providerEnv: {}, reasoningEffort: 'low' })

    const env = mockCreateKimiConnection.mock.calls[0]?.[0] as Record<string, string>
    expect(env).toMatchObject({ KIMI_MODEL_THINKING_EFFORT: 'low' })
    expect(env).not.toHaveProperty('KIMI_MODEL_PROVIDER_TYPE')
  })

  it('passes an explicit provider max output override through the worker config', async () => {
    await createKimiWorkerSession({
      ...config,
      providerEnv: { ...config.providerEnv, KIMI_MODEL_MAX_OUTPUT_SIZE: '32768' },
    })

    expect(mockCreateKimiConnection).toHaveBeenCalledWith(
      expect.objectContaining({
        KIMI_MODEL_MAX_CONTEXT_SIZE: '128000',
        KIMI_MODEL_MAX_OUTPUT_SIZE: '32768',
      }),
      '/workspace/kimi',
      '/home/user/.kimi-code/bin/kimi',
    )
  })

  it('allows session/new to take longer than the 2s request budget but within 5s', async () => {
    vi.useFakeTimers()
    try {
      const fixture = connection()
      fixture.conn.newSession.mockImplementation(
        () =>
          new Promise((resolve) => {
            setTimeout(() => resolve({ sessionId: 'slow-native-id' }), 3_000)
          }),
      )
      mockCreateKimiConnection.mockResolvedValue(fixture)

      const pending = createKimiWorkerSession(config)
      await vi.advanceTimersByTimeAsync(2_000)
      await vi.advanceTimersByTimeAsync(1_000)

      await expect(pending).resolves.toMatchObject({ runtimeSessionId: 'slow-native-id' })
    } finally {
      vi.useRealTimers()
    }
  })

  it('rejects session/new after the 5s startup budget', async () => {
    vi.useFakeTimers()
    try {
      const fixture = connection()
      fixture.conn.newSession.mockImplementation(() => new Promise(() => {}))
      mockCreateKimiConnection.mockResolvedValue(fixture)

      const pending = createKimiWorkerSession(config)
      const rejection = expect(pending).rejects.toThrow(
        'Kimi ACP session/new timed out after 5000ms',
      )
      await vi.advanceTimersByTimeAsync(4_999)
      await vi.advanceTimersByTimeAsync(1)
      await rejection
    } finally {
      vi.useRealTimers()
    }
  })

  it('resumes without replaying history and enables yolo mode', async () => {
    const fixture = connection()
    mockCreateKimiConnection.mockResolvedValue(fixture)

    await createKimiWorkerSession({ ...config, runtimeSessionId: 'existing-kimi-id' })

    expect(fixture.conn.resumeSession).toHaveBeenCalledWith({
      sessionId: 'existing-kimi-id',
      cwd: '/workspace/kimi',
      mcpServers: [],
    })
    expect(fixture.conn.newSession).not.toHaveBeenCalled()
    expect(fixture.conn.setSessionMode).toHaveBeenCalledWith({
      sessionId: 'existing-kimi-id',
      modeId: 'yolo',
    })
  })

  it('maps the observed missing-session ACP error and rejects unrelated failures', () => {
    expect(
      classifyKimiResumeFailure({
        code: -32602,
        message: 'Invalid params: Unknown sessionId: missing',
        data: { sessionId: 'missing' },
      }),
    ).toBe('not_found')
    expect(
      classifyKimiResumeFailure({ code: -32602, message: 'Invalid params: bad cwd' }),
    ).toBeUndefined()
    expect(classifyKimiResumeFailure(new Error('network timeout'))).toBeUndefined()
  })

  it('cleans up the ACP process when startup configuration fails', async () => {
    const fixture = connection()
    fixture.conn.setSessionMode.mockRejectedValue(new Error('mode unavailable'))
    mockCreateKimiConnection.mockResolvedValue(fixture)

    await expect(createKimiWorkerSession(config)).rejects.toThrow('mode unavailable')
    expect(fixture.proc.kill).toHaveBeenCalledOnce()
  })
})

describe('mapKimiProviderEnv', () => {
  it('maps Anthropic and Kimi profiles to official temporary model variables', () => {
    expect(
      mapKimiProviderEnv({
        ANTHROPIC_AUTH_TOKEN: 'anthropic-secret',
        ANTHROPIC_BASE_URL: 'https://anthropic.example',
        ANTHROPIC_MODEL: 'claude-a[200k]',
      }),
    ).toEqual({
      KIMI_MODEL_PROVIDER_TYPE: 'anthropic',
      KIMI_MODEL_API_KEY: 'anthropic-secret',
      KIMI_MODEL_BASE_URL: 'https://anthropic.example',
      KIMI_MODEL_NAME: 'claude-a',
      KIMI_MODEL_MAX_CONTEXT_SIZE: '200000',
      KIMI_MODEL_MAX_OUTPUT_SIZE: '65536',
    })
    expect(mapKimiProviderEnv({ KIMI_API_KEY: 'kimi-secret' })).toEqual({
      KIMI_MODEL_PROVIDER_TYPE: 'kimi',
      KIMI_MODEL_API_KEY: 'kimi-secret',
      KIMI_MODEL_BASE_URL: '',
      KIMI_MODEL_NAME: 'kimi-for-coding',
    })
  })

  it('uses the default max output for models without a context suffix and honors an override', () => {
    expect(
      mapKimiProviderEnv({
        ANTHROPIC_AUTH_TOKEN: 'secret',
        ANTHROPIC_BASE_URL: 'https://anthropic.example',
        ANTHROPIC_MODEL: 'claude-b',
      }),
    ).toEqual({
      KIMI_MODEL_PROVIDER_TYPE: 'anthropic',
      KIMI_MODEL_API_KEY: 'secret',
      KIMI_MODEL_BASE_URL: 'https://anthropic.example',
      KIMI_MODEL_NAME: 'claude-b',
      KIMI_MODEL_MAX_OUTPUT_SIZE: '65536',
    })
    expect(
      mapKimiProviderEnv({
        ANTHROPIC_AUTH_TOKEN: 'secret',
        ANTHROPIC_BASE_URL: 'https://anthropic.example',
        ANTHROPIC_MODEL: 'claude-b[200k]',
        KIMI_MODEL_MAX_OUTPUT_SIZE: '32768',
      }),
    ).toEqual({
      KIMI_MODEL_PROVIDER_TYPE: 'anthropic',
      KIMI_MODEL_API_KEY: 'secret',
      KIMI_MODEL_BASE_URL: 'https://anthropic.example',
      KIMI_MODEL_NAME: 'claude-b',
      KIMI_MODEL_MAX_CONTEXT_SIZE: '200000',
      KIMI_MODEL_MAX_OUTPUT_SIZE: '32768',
    })
  })

  it('returns no overrides in builtin mode (empty provider env)', () => {
    expect(mapKimiProviderEnv({})).toEqual({})
  })
})
