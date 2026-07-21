/**
 * createGooseConnection resourceScope 接入单元测试
 *
 * 验证 P2c：goose ACP 主进程通过 proc.pid attach 到 session cgroup，
 * attach 失败 fail-closed（kill proc + 抛错），无 scope 时正常连接（Noop 兼容），
 * 且 resourceScope 透传给内部 TerminalManager。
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
    kill: ReturnType<typeof vi.fn>
  }
  child.pid = 20000 + allChildren.length
  child.stdin = new PassThrough()
  child.stdout = new PassThrough()
  child.stdio = [child.stdin, child.stdout, new PassThrough(), new PassThrough()]
  child.exitCode = null
  child.kill = vi.fn()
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

function lastChild() {
  return allChildren[allChildren.length - 1]
}

function createMockScope(
  overrides: Partial<import('../../../src/resources/interface').RuntimeResourceScope> = {},
): import('../../../src/resources/interface').RuntimeResourceScope {
  return {
    sessionId: 'test-session',
    attachPid: vi.fn().mockResolvedValue(undefined),
    kill: vi.fn().mockResolvedValue(undefined),
    stats: vi.fn().mockResolvedValue({
      cpuUsageUsec: 0,
      cpuThrottledUsec: 0,
      cpuNrThrottled: 0,
      memoryCurrent: 0,
      memoryPeak: 0,
      pidsCurrent: 0,
      ioStats: [],
    }),
    close: vi.fn().mockResolvedValue(undefined),
    isAlive: vi.fn().mockResolvedValue(true),
    ...overrides,
  }
}

const config = { provider: 'openai', model: 'gpt-4', env: {} }

beforeEach(() => {
  allChildren.length = 0
  spawnFailNext = null
  mockInitialize.mockResolvedValue({})
})
afterEach(() => vi.clearAllMocks())

// ─── 测试 ────────────────────────────────────────────────────────────────

describe('createGooseConnection resourceScope 接入', () => {
  it('spawn goose 后把 ACP 主进程 attach 到 scope', async () => {
    const scope = createMockScope()
    await createGooseConnection(config, '/tmp/test', scope)
    expect(scope.attachPid).toHaveBeenCalledWith(allChildren[0].pid)
  })

  it('attach 主进程在 initialize 之前完成（先隔离再握手）', async () => {
    const order: string[] = []
    const scope = createMockScope({
      attachPid: vi.fn().mockImplementation(async () => {
        order.push('attach')
      }),
    })
    mockInitialize.mockImplementation(async () => {
      order.push('initialize')
      return {}
    })
    await createGooseConnection(config, '/tmp/test', scope)
    expect(order).toEqual(['attach', 'initialize'])
  })

  it('attach 失败 → kill proc 并抛错（fail-closed）', async () => {
    const scope = createMockScope({
      attachPid: vi.fn().mockRejectedValue(new Error('EACCES cgroup.procs')),
    })
    await expect(createGooseConnection(config, '/tmp/test', scope)).rejects.toThrow(
      'EACCES cgroup.procs',
    )
    expect(allChildren[0].kill).toHaveBeenCalled()
    // fail-closed：attach 失败不应继续 initialize
    expect(mockInitialize).not.toHaveBeenCalled()
  })

  it('无 scope 时正常连接（Noop/未接入兼容）', async () => {
    const conn = await createGooseConnection(config, '/tmp/test')
    expect(conn.proc).toBeDefined()
    expect(conn.terminalManager).toBeDefined()
  })

  it('把 scope 透传给内部 TerminalManager（terminal 子进程也受管控）', async () => {
    const scope = createMockScope()
    const conn = await createGooseConnection(config, '/tmp/test', scope)
    ;(scope.attachPid as ReturnType<typeof vi.fn>).mockClear()

    await conn.terminalManager.createTerminal({ sessionId: 's1', command: 'echo hi' })

    // terminal 子进程（最后一个 spawn 的 child）也被 attach
    expect(scope.attachPid).toHaveBeenCalledWith(lastChild().pid)
  })
})
