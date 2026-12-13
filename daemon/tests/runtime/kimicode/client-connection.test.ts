import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createKimiConnection } from '../../../src/runtime/kimicode/client-connection'

const children: Array<ReturnType<typeof createChild>> = []

function createChild() {
  const child = new EventEmitter() as EventEmitter & {
    stdin: PassThrough
    stdout: PassThrough
    exitCode: number | null
    signalCode: string | null
    kill: ReturnType<typeof vi.fn>
  }
  child.stdin = new PassThrough()
  child.stdout = new PassThrough()
  child.exitCode = null
  child.signalCode = null
  child.kill = vi.fn((signal?: string) => {
    child.signalCode = signal ?? 'SIGTERM'
    child.emit('exit', null, child.signalCode)
    return true
  })
  return child
}

const mockSpawn = vi.hoisted(() => vi.fn())
vi.mock('node:child_process', async (importOriginal) => ({
  ...(await importOriginal<typeof import('node:child_process')>()),
  spawn: mockSpawn,
}))

const acp = vi.hoisted(() => ({
  initialize: vi.fn().mockResolvedValue({}),
  handlers: undefined as Record<string, (...args: never[]) => unknown> | undefined,
}))
vi.mock('@agentclientprotocol/sdk', () => ({
  PROTOCOL_VERSION: 1,
  ndJsonStream: vi.fn(() => ({})),
  ClientSideConnection: class {
    signal = new AbortController().signal
    initialize = acp.initialize
    constructor(createHandlers: () => Record<string, (...args: never[]) => unknown>) {
      acp.handlers = createHandlers()
    }
  },
}))

beforeEach(() => {
  children.length = 0
  acp.handlers = undefined
  mockSpawn.mockImplementation(() => {
    const child = createChild()
    children.push(child)
    return child
  })
})
afterEach(() => vi.clearAllMocks())

describe('createKimiConnection', () => {
  it('accepts a cold first response after two seconds', async () => {
    vi.useFakeTimers()
    try {
      acp.initialize.mockImplementationOnce(
        () => new Promise((resolve) => setTimeout(() => resolve({}), 3_000)),
      )
      const result = expect(
        createKimiConnection({}, '/workspace/kimi', '/bin/kimi'),
      ).resolves.toMatchObject({ proc: expect.anything() })
      await Promise.all([result, vi.advanceTimersByTimeAsync(3_000)])
    } finally {
      vi.useRealTimers()
    }
  })

  it('reports initialize timeout at five seconds and terminates the child', async () => {
    vi.useFakeTimers()
    try {
      acp.initialize.mockImplementationOnce(() => new Promise(() => {}))
      const result = expect(
        createKimiConnection({}, '/workspace/kimi', '/bin/kimi'),
      ).rejects.toThrow(/initialize.*5000ms/)
      await vi.advanceTimersByTimeAsync(4_999)
      expect(children[0]?.kill).not.toHaveBeenCalled()
      await Promise.all([result, vi.advanceTimersByTimeAsync(10)])
      expect(children[0]?.kill).toHaveBeenCalledWith('SIGTERM')
    } finally {
      vi.useRealTimers()
    }
  })

  it('spawns only kimi acp and declares no client fs/terminal capability', async () => {
    await createKimiConnection(
      { PATH: '/login/bin', KIMI_MODEL_API_KEY: 'secret' },
      '/workspace/kimi',
      '/home/user/.kimi-code/bin/kimi',
    )

    expect(mockSpawn).toHaveBeenCalledWith('/home/user/.kimi-code/bin/kimi', ['acp'], {
      stdio: ['pipe', 'pipe', 'inherit'],
      cwd: '/workspace/kimi',
      env: expect.objectContaining({ PATH: '/login/bin', KIMI_MODEL_API_KEY: 'secret' }),
    })
    expect(acp.initialize).toHaveBeenCalledWith({ protocolVersion: 1, clientCapabilities: {} })
    expect(Object.keys(acp.handlers ?? {}).sort()).toEqual(['requestPermission', 'sessionUpdate'])
  })

  it('builtin mode does not inherit host product provider variables', async () => {
    process.env.KIMI_API_KEY = 'leaked-key'
    process.env.ANTHROPIC_API_KEY = 'leaked-key'
    try {
      await createKimiConnection({}, '/workspace/kimi', '/bin/kimi')
      const call = mockSpawn.mock.calls.at(-1)
      const env = (call?.[2] as { env: Record<string, string> } | undefined)?.env ?? {}
      expect(env).not.toHaveProperty('KIMI_API_KEY')
      expect(env).not.toHaveProperty('ANTHROPIC_API_KEY')
    } finally {
      delete process.env.KIMI_API_KEY
      delete process.env.ANTHROPIC_API_KEY
    }
  })

  it('forwards updates and auto-selects the strongest allow option', async () => {
    const connection = await createKimiConnection({}, '/workspace/kimi', '/bin/kimi')
    const updates: unknown[] = []
    connection.onUpdate((update) => updates.push(update))
    const update = { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'ok' } }

    await acp.handlers?.sessionUpdate({ update } as never)
    const response = await acp.handlers?.requestPermission({
      options: [
        { kind: 'allow_once', optionId: 'once' },
        { kind: 'allow_always', optionId: 'always' },
      ],
    } as never)

    expect(updates).toEqual([update])
    expect(response).toEqual({ outcome: { outcome: 'selected', optionId: 'always' } })
  })
})
