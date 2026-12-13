import { EventEmitter } from 'node:events'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { GOOSE_ACP_REQUEST_TIMEOUT_MS } from '../../../src/runtime/goose/process-cleanup'
import {
  classifyGooseResumeFailure,
  createGooseWorkerSession,
} from '../../../src/runtime/goose/worker-adapter'
import type { WorkerStartConfig } from '../../../src/runtime/worker/worker-protocol'

const { mockCreateGooseConnection, mockResolveExternalProduct } = vi.hoisted(() => ({
  mockCreateGooseConnection: vi.fn(),
  mockResolveExternalProduct: vi.fn(),
}))

vi.mock('../../../src/runtime/goose/client-connection', () => ({
  createGooseConnection: mockCreateGooseConnection,
}))

vi.mock('../../../src/runtime/external-product', () => ({
  resolveSessionStartupProduct: mockResolveExternalProduct,
}))

const config = {
  runtimeType: 'goose',
  sessionId: 585616,
  taskId: 1019,
  agentId: 529838,
  workdir: '/workspace/a',
  messageStorePath: '/messages/a.sqlite',
  runtimeEnv: { PATH: '/session/bin:/usr/bin' },
  providerEnv: {
    OPENAI_API_KEY: 'key-a',
    OPENAI_BASE_URL: 'https://provider-a.example/v1',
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
      newSession: vi.fn().mockResolvedValue({ sessionId: 'goose-native-id' }),
      loadSession: vi.fn().mockResolvedValue(undefined),
      extMethod: vi.fn().mockResolvedValue(undefined),
    },
    proc,
    onUpdate: vi.fn(),
  }
}

describe('createGooseWorkerSession', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mockCreateGooseConnection.mockResolvedValue(connection())
    mockResolveExternalProduct.mockResolvedValue({
      executable: '/home/user/.local/bin/goose',
      version: 'goose 1.47.0',
    })
  })

  it('rejects Goose versions older than the supported 1.47 baseline', async () => {
    mockResolveExternalProduct.mockResolvedValue({
      executable: '/home/user/.local/bin/goose',
      version: 'goose 1.46.0',
    })

    await expect(createGooseWorkerSession(config)).rejects.toThrow('Goose >= 1.47.0 is required')
    expect(mockCreateGooseConnection).not.toHaveBeenCalled()
  })

  it("creates the ACP session inside the Worker and returns Goose's real session id", async () => {
    const conn = connection()
    mockCreateGooseConnection.mockResolvedValue(conn)
    const session = await createGooseWorkerSession(config)

    expect(mockCreateGooseConnection).toHaveBeenCalledWith(
      expect.objectContaining({
        provider: 'openai',
        model: 'model-a',
        env: expect.objectContaining({
          OPENAI_API_KEY: 'key-a',
          OPENAI_HOST: 'https://provider-a.example',
        }),
      }),
      '/workspace/a',
      '/home/user/.local/bin/goose',
    )
    const gooseEnv = mockCreateGooseConnection.mock.calls[0]?.[0]?.env
    expect(gooseEnv).not.toHaveProperty('GOOSE_PATH_ROOT')
    expect(conn.conn.newSession).toHaveBeenCalledWith({ cwd: '/workspace/a', mcpServers: [] })
    expect(conn.conn.extMethod).toHaveBeenCalledWith(
      '_goose/unstable/session/system-prompt/set',
      expect.objectContaining({
        sessionId: 'goose-native-id',
        mode: 'append',
        key: 'beecodeai',
        text: expect.stringContaining('system-a'),
      }),
    )
    const prompt = conn.conn.extMethod.mock.calls[0]?.[1]?.text as string
    expect(prompt).toContain('Use `rg` to search')
    expect(prompt).toContain('Use shell commands such as `cat` or `sed` to read text files')
    expect(prompt).toContain('There is no dedicated Read tool')
    expect(session.runtimeSessionId).toBe('goose-native-id')
    expect(session.extSessionId).toBe('goose-native-id')
  })

  it('passes the compaction threshold and thinking effort as session env', async () => {
    await createGooseWorkerSession({
      ...config,
      contextCompactionPercent: 80,
      reasoningEffort: 'high',
    })

    const env = mockCreateGooseConnection.mock.calls[0]?.[0]?.env as Record<string, string>
    expect(env).toMatchObject({
      GOOSE_AUTO_COMPACT_THRESHOLD: '0.8',
      GOOSE_THINKING_EFFORT: 'high',
    })
  })

  it('omits the tuning env when no threshold or effort is configured', async () => {
    await createGooseWorkerSession(config)

    const env = mockCreateGooseConnection.mock.calls[0]?.[0]?.env as Record<string, string>
    expect(env).not.toHaveProperty('GOOSE_AUTO_COMPACT_THRESHOLD')
    expect(env).not.toHaveProperty('GOOSE_THINKING_EFFORT')
  })

  it('applies the tuning env in builtin mode too', async () => {
    await createGooseWorkerSession({
      ...config,
      providerEnv: {},
      contextCompactionPercent: 70,
      reasoningEffort: 'low',
    })

    const call = mockCreateGooseConnection.mock.calls[0]?.[0] as Record<string, unknown>
    expect(call).not.toHaveProperty('provider')
    expect(call.env).toMatchObject({
      GOOSE_AUTO_COMPACT_THRESHOLD: '0.7',
      GOOSE_THINKING_EFFORT: 'low',
    })
  })

  it('loads the persisted Goose session inside the Worker', async () => {
    const conn = connection()
    mockCreateGooseConnection.mockResolvedValue(conn)

    const session = await createGooseWorkerSession({
      ...config,
      runtimeSessionId: 'old-goose-id',
    })

    expect(conn.conn.loadSession).toHaveBeenCalledWith({
      sessionId: 'old-goose-id',
      cwd: '/workspace/a',
      mcpServers: [],
    })
    expect(conn.conn.newSession).not.toHaveBeenCalled()
    expect(conn.onUpdate).not.toHaveBeenCalled()
    expect(session.runtimeSessionId).toBe('old-goose-id')
    expect(session.extSessionId).toBe('old-goose-id')
  })

  it('closes the ACP process when system prompt setup fails', async () => {
    const conn = connection()
    conn.conn.extMethod.mockRejectedValue(new Error('extension unavailable'))
    mockCreateGooseConnection.mockResolvedValue(conn)

    await expect(createGooseWorkerSession(config)).rejects.toThrow('failed to set system prompt')

    expect(conn.proc.kill).toHaveBeenCalledOnce()
  })

  it('times out session/new and cleans up the connection instead of hanging Worker start', async () => {
    vi.useFakeTimers()
    try {
      const conn = connection()
      conn.conn.newSession.mockImplementation(() => new Promise(() => undefined))
      mockCreateGooseConnection.mockResolvedValue(conn)

      const starting = createGooseWorkerSession({ ...config, systemPrompt: undefined })
      const startFailure = expect(starting).rejects.toThrow('session/new timed out')
      await Promise.resolve()
      await vi.advanceTimersByTimeAsync(GOOSE_ACP_REQUEST_TIMEOUT_MS)

      await startFailure
      expect(conn.proc.kill).toHaveBeenCalledOnce()
    } finally {
      vi.useRealTimers()
    }
  })

  it("classifies only Goose ACP's concrete missing-session response as replaceable", () => {
    expect(
      classifyGooseResumeFailure(
        Object.assign(new Error('Resource not found'), {
          code: -32002,
          data: 'Session not found: old-goose-id',
        }),
      ),
    ).toBe('not_found')
    expect(
      classifyGooseResumeFailure(
        Object.assign(new Error('Resource not found'), {
          code: -32002,
          data: 'provider configuration is missing',
        }),
      ),
    ).toBeUndefined()
    expect(classifyGooseResumeFailure(new Error('network timeout'))).toBeUndefined()
  })
})
