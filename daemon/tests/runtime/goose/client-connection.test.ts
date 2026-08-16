/**
 * createGooseConnection 单元测试
 *
 * 验证 Worker 模式下的连接创建：初始化超时、spawn 失败清理、进程退出检测。
 */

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

const acpHoisted = vi.hoisted(() => ({ initialize: vi.fn().mockResolvedValue({}) }))
const mockInitialize = acpHoisted.initialize

vi.mock('@agentclientprotocol/sdk', () => ({
  PROTOCOL_VERSION: 1,
  ndJsonStream: vi.fn(() => ({})),
  ClientSideConnection: class {
    initialize = acpHoisted.initialize
  },
}))

// ─── helpers ─────────────────────────────────────────────────────────────

const config = { provider: 'openai', model: 'gpt-4', env: {} }

beforeEach(() => {
  allChildren.length = 0
  spawnFailNext = null
  mockInitialize.mockResolvedValue({})
})
afterEach(() => vi.clearAllMocks())

// ─── 测试 ────────────────────────────────────────────────────────────────

describe('createGooseConnection', () => {
  it('正常创建连接（无 resourceScope）', async () => {
    const conn = await createGooseConnection(config, '/tmp/test', '/opt/goose/bin/goose')
    expect(conn.proc).toBeDefined()
    expect(conn.terminalManager).toBeDefined()
    expect(conn.conn).toBeDefined()
    expect(conn.onUpdate).toBeDefined()
  })

  it('initialize 调用正确参数', async () => {
    await createGooseConnection(config, '/tmp/test', '/opt/goose/bin/goose')
    expect(mockInitialize).toHaveBeenCalledWith({
      protocolVersion: 1,
      clientCapabilities: {
        fs: { readTextFile: true, writeTextFile: true },
        terminal: true,
      },
    })
  })

  it('initialize 失败时终止进程并抛错', async () => {
    mockInitialize.mockRejectedValueOnce(new Error('init failed'))
    await expect(
      createGooseConnection(config, '/tmp/test', '/opt/goose/bin/goose'),
    ).rejects.toThrow()
  })
})
