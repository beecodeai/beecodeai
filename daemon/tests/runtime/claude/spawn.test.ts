/**
 * claude-spawn 单元测试
 *
 * 验证 buildClaudeSpawn 生成的 spawnClaudeCodeProcess 回调：
 * - 用注入的 spawn 复刻 SDK 默认行为（stdio/cwd/env/signal/windowsHide）
 * - 拿到 child.pid 后调用 resourceScope.attachPid(pid)
 * - stderr 数据转发到 stderr 回调
 * - attachPid reject 时 fail-closed（kill child）
 * - child.pid 为 undefined 时不调 attachPid
 */

import { EventEmitter } from 'node:events'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { RuntimeResourceScope } from '../../../src/resources/interface'
import { buildClaudeSpawn } from '../../../src/runtime/claude/spawn'

// ─── fakes ──────────────────────────────────────────────────────────────

/** 伪 ChildProcess：满足 buildClaudeSpawn 需要访问的字段 */
function createFakeChild(pid: number | undefined) {
  const stderr = new EventEmitter()
  const child = {
    pid,
    stderr,
    // Node 语义：kill() 只表示信号已发送，killed 立即为 true，
    // 进程是否真的退出看 exitCode/signalCode（仍为 null = 仍存活）
    killed: false,
    exitCode: null as number | null,
    signalCode: null as string | null,
    kill: vi.fn((_signal?: string) => {
      child.killed = true
      return true
    }),
  }
  return child
}

function createMockScope(
  attachImpl: (pid: number) => Promise<void>,
): RuntimeResourceScope & { attachedPids: number[] } {
  return {
    sessionId: 'sess-1',
    attachedPids: [],
    async attachPid(pid: number) {
      this.attachedPids.push(pid)
      return attachImpl(pid)
    },
    async kill() {},
    async stats() {
      return {
        cpuUsageUsec: 0,
        cpuThrottledUsec: 0,
        cpuNrThrottled: 0,
        memoryCurrent: 0,
        memoryPeak: 0,
        pidsCurrent: 0,
        ioStats: [],
      }
    },
    async close() {},
    async isAlive() {
      return true
    },
  }
}

const spawnOpts = {
  command: '/usr/bin/claude',
  args: ['--foo', 'bar'],
  cwd: '/work',
  env: { PATH: '/bin', FOO: 'baz' },
  signal: new AbortController().signal,
}

// ─── tests ──────────────────────────────────────────────────────────────

describe('buildClaudeSpawn', () => {
  beforeEach(() => {
    vi.useFakeTimers()
  })
  afterEach(() => {
    vi.useRealTimers()
    vi.restoreAllMocks()
  })

  it('用注入的 spawn 以 SDK 默认行为启动进程', () => {
    const child = createFakeChild(1234)
    const spawnImpl = vi.fn(() => child)
    const scope = createMockScope(async () => {})

    const spawnFn = buildClaudeSpawn({
      resourceScope: scope,
      stderr: () => {},
      sessionLabel: 'sess-1',
      spawnImpl: spawnImpl as never,
    })
    const returned = spawnFn(spawnOpts as never)

    expect(spawnImpl).toHaveBeenCalledOnce()
    const [cmd, args, options] = spawnImpl.mock.calls[0] as unknown as [
      string,
      string[],
      Record<string, unknown>,
    ]
    expect(cmd).toBe('/usr/bin/claude')
    expect(args).toEqual(['--foo', 'bar'])
    expect(options.cwd).toBe('/work')
    expect(options.env).toEqual({ PATH: '/bin', FOO: 'baz' })
    expect(options.signal).toBe(spawnOpts.signal)
    expect(options.stdio).toEqual(['pipe', 'pipe', 'pipe'])
    expect(options.windowsHide).toBe(true)
    expect(returned).toBe(child)
  })

  it('spawn 成功后用 child.pid 调用 attachPid', async () => {
    const child = createFakeChild(4321)
    const scope = createMockScope(async () => {})

    const spawnFn = buildClaudeSpawn({
      resourceScope: scope,
      stderr: () => {},
      sessionLabel: 'sess-1',
      spawnImpl: (() => child) as never,
    })
    spawnFn(spawnOpts as never)
    await vi.runAllTimersAsync()

    expect(scope.attachedPids).toEqual([4321])
    expect(child.kill).not.toHaveBeenCalled()
  })

  it('转发 child.stderr 数据到 stderr 回调', () => {
    const child = createFakeChild(1)
    const scope = createMockScope(async () => {})
    const received: string[] = []

    const spawnFn = buildClaudeSpawn({
      resourceScope: scope,
      stderr: (d) => received.push(d),
      sessionLabel: 'sess-1',
      spawnImpl: (() => child) as never,
    })
    spawnFn(spawnOpts as never)
    child.stderr.emit('data', Buffer.from('boom\n'))

    expect(received).toEqual(['boom\n'])
  })

  it('attachPid reject 时 fail-closed 杀掉 child', async () => {
    const child = createFakeChild(999)
    const scope = createMockScope(async () => {
      throw new Error('EACCES')
    })
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {})

    const spawnFn = buildClaudeSpawn({
      resourceScope: scope,
      stderr: () => {},
      sessionLabel: 'sess-1',
      spawnImpl: (() => child) as never,
    })
    spawnFn(spawnOpts as never)
    await vi.runAllTimersAsync()

    expect(child.kill).toHaveBeenCalledWith('SIGTERM')
    expect(errSpy).toHaveBeenCalled()
  })

  it('SIGTERM 后仍未退出（killed=true 但 exitCode/signalCode 仍 null）则升级 SIGKILL', async () => {
    // 用默认 fake：kill 设 killed=true 但不改 exitCode/signalCode（贴合 Node 真实语义），
    // 模拟进程收到 SIGTERM 后未退出——SIGKILL 必须仍然发出
    const child = createFakeChild(999)
    const scope = createMockScope(async () => {
      throw new Error('EACCES')
    })
    vi.spyOn(console, 'error').mockImplementation(() => {})

    const spawnFn = buildClaudeSpawn({
      resourceScope: scope,
      stderr: () => {},
      sessionLabel: 'sess-1',
      spawnImpl: (() => child) as never,
    })
    spawnFn(spawnOpts as never)
    await vi.runAllTimersAsync()

    expect(child.kill).toHaveBeenCalledWith('SIGTERM')
    expect(child.kill).toHaveBeenCalledWith('SIGKILL')
  })

  it('SIGTERM 后进程已退出（exitCode 非 null）则不发 SIGKILL', async () => {
    const child = createFakeChild(999)
    // 收到 SIGTERM 后进程退出
    child.kill = vi.fn((_signal?: string) => {
      child.killed = true
      child.exitCode = 143 // 128 + SIGTERM
      return true
    })
    const scope = createMockScope(async () => {
      throw new Error('EACCES')
    })
    vi.spyOn(console, 'error').mockImplementation(() => {})

    const spawnFn = buildClaudeSpawn({
      resourceScope: scope,
      stderr: () => {},
      sessionLabel: 'sess-1',
      spawnImpl: (() => child) as never,
    })
    spawnFn(spawnOpts as never)
    await vi.runAllTimersAsync()

    expect(child.kill).toHaveBeenCalledWith('SIGTERM')
    expect(child.kill).not.toHaveBeenCalledWith('SIGKILL')
  })

  it('child.pid 为 undefined 时不调用 attachPid', async () => {
    const child = createFakeChild(undefined)
    const scope = createMockScope(async () => {})

    const spawnFn = buildClaudeSpawn({
      resourceScope: scope,
      stderr: () => {},
      sessionLabel: 'sess-1',
      spawnImpl: (() => child) as never,
    })
    spawnFn(spawnOpts as never)
    await vi.runAllTimersAsync()

    expect(scope.attachedPids).toEqual([])
  })
})
