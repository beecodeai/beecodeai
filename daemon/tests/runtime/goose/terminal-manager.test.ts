/**
 * TerminalManager 单元测试
 */

import { EventEmitter } from 'node:events'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { TerminalManager } from '../../../src/runtime/goose/terminal-manager'

// ─── mock spawn ──────────────────────────────────────────────────────────

const spawnCalls: Array<{
  command: string
  args: string[]
  options: Record<string, unknown>
}> = []
const allChildren: Array<ReturnType<typeof createChild>> = []

function createChild() {
  const stdout = new EventEmitter() as EventEmitter & { readable: boolean }
  const stderr = new EventEmitter() as EventEmitter & { readable: boolean }
  const stdin = new EventEmitter() as EventEmitter & {
    end: ReturnType<typeof vi.fn>
  }
  const control = new EventEmitter() as EventEmitter & { readable: boolean }
  stdout.readable = true
  stderr.readable = true
  control.readable = true
  const child = new EventEmitter() as EventEmitter & {
    pid: number
    stdin: EventEmitter & { end: ReturnType<typeof vi.fn> }
    stdout: EventEmitter & { readable: boolean }
    stderr: EventEmitter & { readable: boolean }
    stdio: [undefined, EventEmitter, EventEmitter, EventEmitter]
    kill: ReturnType<typeof vi.fn>
  }
  child.pid = 10000 + allChildren.length
  child.stdin = stdin
  child.stdout = stdout
  child.stderr = stderr
  child.stdio = [undefined, stdout, stderr, control]
  child.stdin.end = vi.fn(() => control.emit('data', '{"type":"spawned"}\n'))
  child.kill = vi.fn()
  return child
}

/** 第 N 次 spawn 应当失败（仅 mock 模式生效） */
let spawnFailAt: Array<{ code: string } | null> = []

vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>()
  return {
    ...actual,
    spawn: vi.fn((command: string, args?: readonly string[], options?: Record<string, unknown>) => {
      const opts = (options ?? {}) as Record<string, unknown>
      spawnCalls.push({ command, args: (args as string[]) ?? [], options: opts })
      const child = createChild()
      allChildren.push(child)
      const idx = spawnCalls.length - 1
      const fail = spawnFailAt[idx]
      if (fail) {
        setTimeout(() => {
          child.emit('error', Object.assign(new Error(fail.code), { code: fail.code }))
        }, 0)
      } else {
        setTimeout(() => child.emit('spawn'), 0)
      }
      return child
    }),
  }
})

beforeEach(() => {
  spawnCalls.length = 0
  allChildren.length = 0
  spawnFailAt = []
})
afterEach(() => vi.clearAllMocks())

// ─── helpers ─────────────────────────────────────────────────────────────

function lastChild() {
  return allChildren[allChildren.length - 1]
}
function exitLast(code: number | null, signal: string | null): void {
  setTimeout(() => lastChild().emit('exit', code, signal), 0)
}

// ─── 测试 ────────────────────────────────────────────────────────────────

describe('TerminalManager', () => {
  describe('createTerminal', () => {
    it('返回 terminalId', async () => {
      const m = new TerminalManager()
      const r = await m.createTerminal({ sessionId: 335153, command: 'echo', args: ['hello'] })
      expect(r.terminalId).toBeTypeOf('string')
      expect(r.terminalId.length).toBeGreaterThan(0)
    })

    it('gate runner 保留结构化 argv，不被 shell 解析', async () => {
      const m = new TerminalManager()
      await m.createTerminal({
        sessionId: 335153,
        command: '/bin/echo',
        args: ['comment', 'create', '--task-id', 'X', '--content', 'hello world'],
      })
      expect(spawnCalls.length).toBe(1)
      const c = spawnCalls[0]
      expect(c.command).toBe(process.execPath)
      expect(c.args).toEqual([
        '--input-type=module',
        '--eval',
        expect.stringContaining("process.stdin.once('end'"),
        '--',
        '/bin/echo',
        'comment',
        'create',
        '--task-id',
        'X',
        '--content',
        'hello world',
      ])
      expect(c.options.detached).toBe(true)
    })

    it('args 为空时 gate runner 转交给 /bin/sh -c（shell 模式）', async () => {
      const m = new TerminalManager()
      // 模拟 Goose 行为：完整 shell 命令塞在 command，args 为空
      await m.createTerminal({
        sessionId: 335153,
        command: 'beecodeai comment create --task-id X --content "hello world"',
      })
      expect(spawnCalls.length).toBe(1)
      const c = spawnCalls[0]
      expect(c.command).toBe(process.execPath)
      expect(c.args).toEqual([
        '--input-type=module',
        '--eval',
        expect.stringContaining("process.stdin.once('end'"),
        '--',
        '/bin/sh',
        '-c',
        'beecodeai comment create --task-id X --content "hello world"',
      ])
      expect(c.options.detached).toBe(true)
    })

    it('指定 cwd', async () => {
      const m = new TerminalManager()
      await m.createTerminal({ sessionId: 335153, command: 'ls', cwd: '/tmp' })
      expect(spawnCalls[0].options.cwd).toBe('/tmp')
    })

    it('合并 env，保留 process.env', async () => {
      const m = new TerminalManager()
      await m.createTerminal({
        sessionId: 335153,
        command: 'echo',
        env: [
          { name: 'MY_VAR', value: 'hello' },
          { name: 'BEECODEAI_TASK_ID', value: 'task-1' },
        ],
      })
      const callEnv = spawnCalls[0].options.env as Record<string, string>
      expect(callEnv.MY_VAR).toBe('hello')
      expect(callEnv.BEECODEAI_TASK_ID).toBeUndefined()
      expect(callEnv.PATH).toBeDefined()
    })
  })

  describe('terminalOutput', () => {
    it('进程未退出时返回 output，无 exitStatus', async () => {
      const m = new TerminalManager()
      const { terminalId } = await m.createTerminal({
        sessionId: 335153,
        command: 'echo',
        args: ['hello'],
      })
      lastChild().stdout!.emit('data', Buffer.from('hello world\n'))
      const r = await m.terminalOutput({ terminalId, sessionId: 335153 })
      expect(r.output).toContain('hello world')
      expect(r.truncated).toBe(false)
      expect(r.exitStatus).toBeUndefined()
    })

    it('进程退出后 output 包含 exitStatus', async () => {
      const m = new TerminalManager()
      const { terminalId } = await m.createTerminal({
        sessionId: 335153,
        command: 'echo',
      })
      exitLast(0, null)
      await new Promise((r) => setTimeout(r, 5))
      const result = await m.terminalOutput({ terminalId, sessionId: 335153 })
      expect(result.exitStatus).toEqual({ exitCode: 0, signal: null })
    })

    it('未知 terminalId 抛错', async () => {
      const m = new TerminalManager()
      await expect(
        m.terminalOutput({ terminalId: 'nonexistent', sessionId: 335153 }),
      ).rejects.toThrow('Terminal not found')
    })
  })

  describe('waitForTerminalExit', () => {
    it('等待进程退出并返回 exitCode', async () => {
      const m = new TerminalManager()
      const { terminalId } = await m.createTerminal({
        sessionId: 335153,
        command: 'echo',
      })
      exitLast(0, null)
      const r = await m.waitForTerminalExit({ terminalId, sessionId: 335153 })
      expect(r.exitCode).toBe(0)
      expect(r.signal).toBeNull()
    })

    it('运行时 error 后 exitPromise 仍 resolve，不挂起', async () => {
      const m = new TerminalManager()
      const { terminalId } = await m.createTerminal({
        sessionId: 335153,
        command: 'echo',
      })
      setTimeout(() => {
        lastChild().emit('error', Object.assign(new Error('EPIPE'), { code: 'EPIPE' }))
      }, 0)
      const r = await m.waitForTerminalExit({ terminalId, sessionId: 335153 })
      expect(r.exitCode).toBeNull()
    })
  })

  describe('killTerminal', () => {
    it('发送 SIGTERM 到进程（直接 spawn）', async () => {
      const m = new TerminalManager()
      const { terminalId } = await m.createTerminal({
        sessionId: 335153,
        command: 'sleep',
        args: ['10'],
      })
      await m.killTerminal({ terminalId, sessionId: 335153 })
      expect(lastChild().kill).toHaveBeenCalledWith('SIGTERM')
    })
  })

  describe('releaseTerminal', () => {
    it('释放后 terminalId 失效', async () => {
      const m = new TerminalManager()
      const { terminalId } = await m.createTerminal({
        sessionId: 335153,
        command: 'echo',
      })
      lastChild().kill.mockImplementation(() => {
        exitLast(null, 'SIGTERM')
        return true
      })
      await m.releaseTerminal({ terminalId, sessionId: 335153 })
      await expect(m.terminalOutput({ terminalId, sessionId: 335153 })).rejects.toThrow(
        'Terminal not found',
      )
    })

    it('已释放的 terminal 不报错', async () => {
      const m = new TerminalManager()
      const { terminalId } = await m.createTerminal({
        sessionId: 335153,
        command: 'echo',
      })
      lastChild().kill.mockImplementation(() => {
        exitLast(null, 'SIGTERM')
        return true
      })
      await m.releaseTerminal({ terminalId, sessionId: 335153 })
      await expect(m.releaseTerminal({ terminalId, sessionId: 335153 })).resolves.toEqual({})
    })
  })

  describe('shutdown', () => {
    it('清理所有 terminal', async () => {
      const m = new TerminalManager()
      const { terminalId: id1 } = await m.createTerminal({
        sessionId: 335153,
        command: 'a',
      })
      const firstChild = lastChild()
      const { terminalId: id2 } = await m.createTerminal({
        sessionId: 335153,
        command: 'b',
      })
      const secondChild = lastChild()
      firstChild.kill.mockImplementation(() => {
        setTimeout(() => firstChild.emit('exit', null, 'SIGTERM'), 0)
        return true
      })
      secondChild.kill.mockImplementation(() => {
        setTimeout(() => secondChild.emit('exit', null, 'SIGTERM'), 0)
        return true
      })
      await m.shutdown()
      await expect(m.terminalOutput({ terminalId: id1, sessionId: 335153 })).rejects.toThrow(
        'Terminal not found',
      )
      await expect(m.terminalOutput({ terminalId: id2, sessionId: 335153 })).rejects.toThrow(
        'Terminal not found',
      )
    })
  })

  describe('output truncation', () => {
    it('超过 outputByteLimit 时截断并标记 truncated', async () => {
      const m = new TerminalManager()
      const { terminalId } = await m.createTerminal({
        sessionId: 335153,
        command: 'cat',
        outputByteLimit: 10,
      })
      lastChild().stdout!.emit('data', Buffer.from('hello world!'))
      const r = await m.terminalOutput({ terminalId, sessionId: 335153 })
      expect(r.truncated).toBe(true)
      expect(Buffer.byteLength(r.output, 'utf8')).toBeLessThanOrEqual(14)
    })
  })
})
