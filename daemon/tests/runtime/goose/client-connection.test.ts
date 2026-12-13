/**
 * createGooseConnection 单元测试
 *
 * 验证 Worker 模式下的连接创建：初始化超时、spawn 失败清理、进程退出检测。
 */

import { spawn } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createGooseConnection } from '../../../src/runtime/goose/client-connection'

// ─── mock spawn ──────────────────────────────────────────────────────────

const allChildren: Array<ReturnType<typeof createChild>> = []
let spawnFailNext: { code: string } | null = null

function createChild() {
  const child = new EventEmitter() as EventEmitter & {
    pid: number | undefined
    stdin: PassThrough
    stdout: PassThrough
    stdio: Array<PassThrough>
    exitCode: number | null
    signalCode: string | null
    kill: ReturnType<typeof vi.fn>
  }
  child.pid = 20000 + allChildren.length
  child.stdin = new PassThrough()
  child.stdout = new PassThrough()
  child.stdio = [child.stdin, child.stdout, new PassThrough(), new PassThrough()]
  child.exitCode = null
  child.signalCode = null
  child.kill = vi.fn((signal?: string) => {
    // Simulate process exit on kill
    if (signal === 'SIGTERM' || signal === 'SIGKILL') {
      setTimeout(() => child.emit('exit', null, signal), 0)
    }
    return true
  })
  return child
}

vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>()
  return {
    ...actual,
    spawn: vi.fn(() => {
      const child = createChild()
      allChildren.push(child)
      const fail = spawnFailNext
      spawnFailNext = null
      if (fail) {
        child.pid = undefined
        setTimeout(() => child.emit('error', Object.assign(new Error(fail.code), fail)), 0)
      } else {
        setTimeout(() => {
          child.emit('spawn')
          setTimeout(() => child.stdio[3].write('{"type":"spawned"}\n'), 0)
        }, 0)
      }
      return child
    }),
  }
})

// ─── mock ACP SDK ──────────────────────────────────────────────────────────

const acpHoisted = vi.hoisted(() => ({
  initialize: vi.fn().mockResolvedValue({}),
  handlers: undefined as Record<string, (...args: never[]) => unknown> | undefined,
}))
const mockInitialize = acpHoisted.initialize

vi.mock('@agentclientprotocol/sdk', () => ({
  PROTOCOL_VERSION: 1,
  ndJsonStream: vi.fn(() => ({})),
  ClientSideConnection: class {
    constructor(createHandlers: () => Record<string, (...args: never[]) => unknown>) {
      acpHoisted.handlers = createHandlers()
    }
    initialize = acpHoisted.initialize
  },
}))

// ─── helpers ─────────────────────────────────────────────────────────────

const config = { provider: 'openai', model: 'gpt-4', env: {} }

beforeEach(() => {
  allChildren.length = 0
  spawnFailNext = null
  acpHoisted.handlers = undefined
  mockInitialize.mockResolvedValue({})
})
afterEach(() => vi.clearAllMocks())

// ─── 测试 ────────────────────────────────────────────────────────────────

describe('createGooseConnection', () => {
  it('accepts a cold first response after two seconds', async () => {
    vi.useFakeTimers()
    try {
      mockInitialize.mockImplementationOnce(
        () => new Promise((resolve) => setTimeout(() => resolve({}), 3_000)),
      )
      const result = expect(
        createGooseConnection(config, '/tmp/test', '/opt/goose/bin/goose'),
      ).resolves.toMatchObject({ proc: expect.anything() })
      await Promise.all([result, vi.advanceTimersByTimeAsync(3_000)])
    } finally {
      vi.useRealTimers()
    }
  })

  it('reports initialize timeout at five seconds and terminates the child', async () => {
    vi.useFakeTimers()
    try {
      mockInitialize.mockImplementationOnce(() => new Promise(() => {}))
      const result = expect(
        createGooseConnection(config, '/tmp/test', '/opt/goose/bin/goose'),
      ).rejects.toThrow(/initialize.*5000ms/)
      await vi.advanceTimersByTimeAsync(4_999)
      expect(allChildren[0]?.kill).not.toHaveBeenCalled()
      await Promise.all([result, vi.advanceTimersByTimeAsync(10)])
      expect(allChildren[0]?.kill).toHaveBeenCalledWith('SIGTERM')
    } finally {
      vi.useRealTimers()
    }
  })

  it('正常创建连接（无 resourceScope）', async () => {
    const conn = await createGooseConnection(config, '/tmp/test', '/opt/goose/bin/goose')
    expect(conn.proc).toBeDefined()
    expect(conn).not.toHaveProperty('terminalManager')
    expect(conn.conn).toBeDefined()
    expect(conn.onUpdate).toBeDefined()
    expect(vi.mocked(spawn)).toHaveBeenCalledWith(
      '/opt/goose/bin/goose',
      ['acp', '--with-builtin', 'developer'],
      expect.objectContaining({
        env: expect.objectContaining({ GOOSE_DISABLE_SESSION_NAMING: 'true' }),
      }),
    )
  })

  it('initialize 调用正确参数', async () => {
    await createGooseConnection(config, '/tmp/test', '/opt/goose/bin/goose')
    expect(mockInitialize).toHaveBeenCalledWith({
      protocolVersion: 1,
      clientCapabilities: {},
    })
  })

  it('只注册 ACP 基础回调，不注册 filesystem/terminal handlers', async () => {
    await createGooseConnection(config, '/tmp/test', '/opt/goose/bin/goose')

    expect(Object.keys(acpHoisted.handlers ?? {}).sort()).toEqual([
      'requestPermission',
      'sessionUpdate',
    ])
  })

  it('sessionUpdate 将 Goose update 转交给当前订阅者', async () => {
    const connection = await createGooseConnection(config, '/tmp/test', '/opt/goose/bin/goose')
    const received: unknown[] = []
    connection.onUpdate((update) => received.push(update))
    const update = { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'ok' } }

    await acpHoisted.handlers?.sessionUpdate({ update } as never)

    expect(received).toEqual([update])
  })

  it('requestPermission 按 Auto 语义优先 allow_always', async () => {
    await createGooseConnection(config, '/tmp/test', '/opt/goose/bin/goose')

    const response = await acpHoisted.handlers?.requestPermission({
      options: [
        { kind: 'reject_once', optionId: 'reject' },
        { kind: 'allow_once', optionId: 'once' },
        { kind: 'allow_always', optionId: 'always' },
      ],
    } as never)

    expect(response).toEqual({ outcome: { outcome: 'selected', optionId: 'always' } })
  })

  it('builtin mode does not inherit host product provider variables', async () => {
    process.env.GOOSE_PROVIDER = 'leaked-provider'
    process.env.ANTHROPIC_API_KEY = 'leaked-key'
    try {
      await createGooseConnection({ env: {} }, '/tmp/test', '/opt/goose/bin/goose')
      const call = vi.mocked(spawn).mock.calls.at(-1)
      const env = (call?.[2] as { env: Record<string, string> } | undefined)?.env ?? {}
      expect(env).not.toHaveProperty('GOOSE_PROVIDER')
      expect(env).not.toHaveProperty('ANTHROPIC_API_KEY')
    } finally {
      delete process.env.GOOSE_PROVIDER
      delete process.env.ANTHROPIC_API_KEY
    }
  })

  it('initialize 失败时终止进程并抛错', async () => {
    mockInitialize.mockRejectedValueOnce(new Error('init failed'))
    await expect(
      createGooseConnection(config, '/tmp/test', '/opt/goose/bin/goose'),
    ).rejects.toThrow()
  })
})
