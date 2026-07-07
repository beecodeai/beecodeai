/**
 * TerminalManager 单元测试
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { TerminalManager } from '../../../src/runtime/goose/terminal-manager'

// ─── mock spawn ──────────────────────────────────────────────────────────

const { getMockChild, resetMockChild } = vi.hoisted(() => {
  const { EventEmitter: EE } = require('node:events') as typeof import('node:events')

  function createMockChild() {
    const stdout = new EE() as EE & { readable: boolean }
    const stderr = new EE() as EE & { readable: boolean }
    stdout.readable = true
    stderr.readable = true

    const child = new EE() as EE & {
      pid: number
      stdout: EE & { readable: boolean }
      stderr: EE & { readable: boolean }
      kill: ReturnType<typeof vi.fn>
    }
    child.pid = 12345
    child.stdout = stdout
    child.stderr = stderr
    child.kill = vi.fn()
    return child
  }

  let current = createMockChild()
  return {
    getMockChild: () => current,
    resetMockChild: () => {
      current = createMockChild()
    },
  }
})

vi.mock('node:child_process', () => ({
  spawn: vi.fn(() => getMockChild()),
}))

beforeEach(() => resetMockChild())
afterEach(() => vi.clearAllMocks())

// ─── 测试 ────────────────────────────────────────────────────────────────

describe('TerminalManager', () => {
  describe('createTerminal', () => {
    it('返回 terminalId', async () => {
      const manager = new TerminalManager()
      const result = await manager.createTerminal({
        sessionId: 's1',
        command: 'echo',
        args: ['hello'],
      })
      expect(result.terminalId).toBeTypeOf('string')
      expect(result.terminalId.length).toBeGreaterThan(0)
    })

    it('默认 cwd 用 process.cwd()', async () => {
      const { spawn } = await import('node:child_process')
      const manager = new TerminalManager()
      await manager.createTerminal({ sessionId: 's1', command: 'pwd' })
      const callArgs = vi.mocked(spawn).mock.calls[0]
      expect(callArgs[2]?.cwd).toBe(process.cwd())
    })

    it('指定 cwd', async () => {
      const { spawn } = await import('node:child_process')
      const manager = new TerminalManager()
      await manager.createTerminal({
        sessionId: 's1',
        command: 'ls',
        cwd: '/tmp',
      })
      expect(vi.mocked(spawn).mock.calls[0][2]?.cwd).toBe('/tmp')
    })

    it('合并 env', async () => {
      const { spawn } = await import('node:child_process')
      const manager = new TerminalManager()
      await manager.createTerminal({
        sessionId: 's1',
        command: 'echo',
        env: [
          { name: 'MY_VAR', value: 'hello' },
          { name: 'BEECODEAI_TASK_ID', value: 'task-1' },
        ],
      })
      const callEnv = vi.mocked(spawn).mock.calls[0][2]?.env as Record<string, string>
      expect(callEnv.MY_VAR).toBe('hello')
      expect(callEnv.BEECODEAI_TASK_ID).toBe('task-1')
      // 保留 process.env 中的值
      expect(callEnv.PATH).toBeDefined()
    })

    it('传 outputByteLimit', async () => {
      const { spawn } = await import('node:child_process')
      const manager = new TerminalManager()
      await manager.createTerminal({
        sessionId: 's1',
        command: 'cat',
        outputByteLimit: 128,
      })
      expect(vi.mocked(spawn).mock.calls[0][2]?.stdio).toEqual(['ignore', 'pipe', 'pipe'])
    })

    it('无 args 时也能正常 spawn', async () => {
      const { spawn } = await import('node:child_process')
      const manager = new TerminalManager()
      await manager.createTerminal({ sessionId: 's1', command: 'date' })
      expect(vi.mocked(spawn).mock.calls[0][1]).toEqual([])
    })
  })

  describe('terminalOutput', () => {
    it('进程未退出时返回 output，无 exitStatus', async () => {
      const manager = new TerminalManager()
      const { terminalId } = await manager.createTerminal({
        sessionId: 's1',
        command: 'echo',
        args: ['hello'],
      })

      // 模拟 stdout 输出
      getMockChild().stdout!.emit('data', Buffer.from('hello world\n'))

      const result = await manager.terminalOutput({ terminalId, sessionId: 's1' })
      expect(result.output).toContain('hello world')
      expect(result.truncated).toBe(false)
      expect(result.exitStatus).toBeUndefined()
    })

    it('进程退出后 output 包含 exitStatus', async () => {
      const manager = new TerminalManager()
      const { terminalId } = await manager.createTerminal({
        sessionId: 's1',
        command: 'echo',
      })

      getMockChild().emit('exit', 0, null)

      const result = await manager.terminalOutput({ terminalId, sessionId: 's1' })
      expect(result.exitStatus).toEqual({ exitCode: 0, signal: null })
    })

    it('未知 terminalId 抛错', async () => {
      const manager = new TerminalManager()
      await expect(
        manager.terminalOutput({ terminalId: 'nonexistent', sessionId: 's1' }),
      ).rejects.toThrow('Terminal not found')
    })
  })

  describe('waitForTerminalExit', () => {
    it('等待进程退出并返回 exitCode', async () => {
      const manager = new TerminalManager()
      const { terminalId } = await manager.createTerminal({
        sessionId: 's1',
        command: 'echo',
      })

      // 异步 emit exit
      setTimeout(() => getMockChild().emit('exit', 0, null), 10)
      const result = await manager.waitForTerminalExit({ terminalId, sessionId: 's1' })
      expect(result.exitCode).toBe(0)
      expect(result.signal).toBeNull()
    })

    it('返回 signal', async () => {
      const manager = new TerminalManager()
      const { terminalId } = await manager.createTerminal({
        sessionId: 's1',
        command: 'sleep',
        args: ['10'],
      })

      setTimeout(() => getMockChild().emit('exit', null, 'SIGTERM'), 10)
      const result = await manager.waitForTerminalExit({ terminalId, sessionId: 's1' })
      expect(result.exitCode).toBeNull()
      expect(result.signal).toBe('SIGTERM')
    })
  })

  describe('killTerminal', () => {
    it('发送 SIGTERM 到进程', async () => {
      const manager = new TerminalManager()
      const { terminalId } = await manager.createTerminal({
        sessionId: 's1',
        command: 'sleep',
        args: ['10'],
      })

      await manager.killTerminal({ terminalId, sessionId: 's1' })
      expect(getMockChild().kill).toHaveBeenCalledWith('SIGTERM')
    })

    it('已退出的进程不重复 kill', async () => {
      const manager = new TerminalManager()
      const { terminalId } = await manager.createTerminal({
        sessionId: 's1',
        command: 'echo',
      })

      getMockChild().emit('exit', 0, null)
      getMockChild().kill.mockClear()

      await manager.killTerminal({ terminalId, sessionId: 's1' })
      expect(getMockChild().kill).not.toHaveBeenCalled()
    })
  })

  describe('releaseTerminal', () => {
    it('kill 进程后 terminalId 失效', async () => {
      const manager = new TerminalManager()
      const { terminalId } = await manager.createTerminal({
        sessionId: 's1',
        command: 'sleep',
        args: ['10'],
      })

      // 让进程在 SIGTERM 后快速退出
      getMockChild().kill.mockImplementation(() => {
        setTimeout(() => getMockChild().emit('exit', null, 'SIGTERM'), 5)
        return true
      })

      await manager.releaseTerminal({ terminalId, sessionId: 's1' })

      // 释放后 terminalId 失效
      await expect(manager.terminalOutput({ terminalId, sessionId: 's1' })).rejects.toThrow(
        'Terminal not found',
      )
    })

    it('已释放的 terminal 不报错', async () => {
      const manager = new TerminalManager()
      const { terminalId } = await manager.createTerminal({
        sessionId: 's1',
        command: 'echo',
      })

      // 让 kill 触发进程退出，避免 releaseTerminal 超时等待
      getMockChild().kill.mockImplementation(() => {
        setTimeout(() => getMockChild().emit('exit', null, 'SIGTERM'), 5)
        return true
      })

      await manager.releaseTerminal({ terminalId, sessionId: 's1' })
      // 二次释放不抛错（terminal 已被删除）
      await expect(manager.releaseTerminal({ terminalId, sessionId: 's1' })).resolves.toEqual({})
    })
  })

  describe('shutdown', () => {
    it('清理所有 terminal', async () => {
      const manager = new TerminalManager()
      const { terminalId: id1 } = await manager.createTerminal({
        sessionId: 's1',
        command: 'a',
      })
      const { terminalId: id2 } = await manager.createTerminal({
        sessionId: 's1',
        command: 'b',
      })

      getMockChild().kill.mockImplementation(() => {
        setTimeout(() => getMockChild().emit('exit', null, 'SIGTERM'), 5)
        return true
      })

      await manager.shutdown()

      await expect(manager.terminalOutput({ terminalId: id1, sessionId: 's1' })).rejects.toThrow(
        'Terminal not found',
      )
      await expect(manager.terminalOutput({ terminalId: id2, sessionId: 's1' })).rejects.toThrow(
        'Terminal not found',
      )
    })
  })

  describe('output truncation', () => {
    it('超过 outputByteLimit 时截断并标记 truncated', async () => {
      const manager = new TerminalManager()
      const { terminalId } = await manager.createTerminal({
        sessionId: 's1',
        command: 'cat',
        outputByteLimit: 10,
      })

      // 写入超过 10 字节的数据
      getMockChild().stdout!.emit('data', Buffer.from('hello world!'))

      const result = await manager.terminalOutput({ terminalId, sessionId: 's1' })
      expect(result.truncated).toBe(true)
      // 输出被截断到约 10 字节
      expect(Buffer.byteLength(result.output, 'utf8')).toBeLessThanOrEqual(14)
    })

    it('未超过上限时不截断', async () => {
      const manager = new TerminalManager()
      const { terminalId } = await manager.createTerminal({
        sessionId: 's1',
        command: 'echo',
        outputByteLimit: 1024,
      })

      getMockChild().stdout!.emit('data', Buffer.from('short'))

      const result = await manager.terminalOutput({ terminalId, sessionId: 's1' })
      expect(result.truncated).toBe(false)
    })
  })

  describe('exit 后不重复 resolve', () => {
    it('多次 exit 不抛错', async () => {
      const manager = new TerminalManager()
      const { terminalId } = await manager.createTerminal({
        sessionId: 's1',
        command: 'echo',
      })

      getMockChild().emit('exit', 0, null)
      // 二次 exit 不应抛错
      expect(() => getMockChild().emit('exit', 0, null)).not.toThrow()

      const result = await manager.waitForTerminalExit({ terminalId, sessionId: 's1' })
      expect(result.exitCode).toBe(0)
    })
  })
})
