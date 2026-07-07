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
/** 设为 true 时使用真实 spawn（用于集成测试），但仍记录 spawnCalls */
let useRealSpawn = false

function createChild() {
  const stdout = new EventEmitter() as EventEmitter & { readable: boolean }
  const stderr = new EventEmitter() as EventEmitter & { readable: boolean }
  stdout.readable = true
  stderr.readable = true
  const child = new EventEmitter() as EventEmitter & {
    pid: number
    stdout: EventEmitter & { readable: boolean }
    stderr: EventEmitter & { readable: boolean }
    kill: ReturnType<typeof vi.fn>
  }
  child.pid = 10000 + allChildren.length
  child.stdout = stdout
  child.stderr = stderr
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
      if (useRealSpawn) {
        return actual.spawn(command, args as string[], opts)
      }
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
  useRealSpawn = false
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
      const r = await m.createTerminal({ sessionId: 's1', command: 'echo', args: ['hello'] })
      expect(r.terminalId).toBeTypeOf('string')
      expect(r.terminalId.length).toBeGreaterThan(0)
    })

    it('直接 spawn 保留 argv，不被 shell 破坏', async () => {
      const m = new TerminalManager()
      await m.createTerminal({
        sessionId: 's1',
        command: 'beecodeai',
        args: ['comment', 'create', '--task-id', 'X', '--content', 'hello world'],
      })
      expect(spawnCalls.length).toBe(1)
      const c = spawnCalls[0]
      expect(c.command).toBe('beecodeai')
      expect(c.args).toEqual(['comment', 'create', '--task-id', 'X', '--content', 'hello world'])
      expect(c.options.detached).toBe(true)
    })

    it('ENOENT 时 fallback 到 /bin/sh -c，使用 detached', async () => {
      spawnFailAt = [{ code: 'ENOENT' }, null]
      const m = new TerminalManager()
      await m.createTerminal({ sessionId: 's1', command: 'unknown-cmd', args: ['--flag'] })
      expect(spawnCalls.length).toBe(2)
      const fb = spawnCalls[1]
      expect(fb.command).toBe('/bin/sh')
      expect(fb.args).toEqual(['-c', 'unknown-cmd --flag'])
      expect(fb.options.detached).toBe(true)
    })

    it('非 ENOENT 的 error（如 EACCES）直接 reject', async () => {
      spawnFailAt = [{ code: 'EACCES' }]
      const m = new TerminalManager()
      await expect(m.createTerminal({ sessionId: 's1', command: 'nope' })).rejects.toThrow('EACCES')
    })

    it('指定 cwd', async () => {
      const m = new TerminalManager()
      await m.createTerminal({ sessionId: 's1', command: 'ls', cwd: '/tmp' })
      expect(spawnCalls[0].options.cwd).toBe('/tmp')
    })

    it('合并 env，保留 process.env', async () => {
      const m = new TerminalManager()
      await m.createTerminal({
        sessionId: 's1',
        command: 'echo',
        env: [
          { name: 'MY_VAR', value: 'hello' },
          { name: 'BEECODEAI_TASK_ID', value: 'task-1' },
        ],
      })
      const callEnv = spawnCalls[0].options.env as Record<string, string>
      expect(callEnv.MY_VAR).toBe('hello')
      expect(callEnv.BEECODEAI_TASK_ID).toBe('task-1')
      expect(callEnv.PATH).toBeDefined()
    })
  })

  describe('terminalOutput', () => {
    it('进程未退出时返回 output，无 exitStatus', async () => {
      const m = new TerminalManager()
      const { terminalId } = await m.createTerminal({
        sessionId: 's1',
        command: 'echo',
        args: ['hello'],
      })
      lastChild().stdout!.emit('data', Buffer.from('hello world\n'))
      const r = await m.terminalOutput({ terminalId, sessionId: 's1' })
      expect(r.output).toContain('hello world')
      expect(r.truncated).toBe(false)
      expect(r.exitStatus).toBeUndefined()
    })

    it('进程退出后 output 包含 exitStatus', async () => {
      const m = new TerminalManager()
      const { terminalId } = await m.createTerminal({
        sessionId: 's1',
        command: 'echo',
      })
      exitLast(0, null)
      await new Promise((r) => setTimeout(r, 5))
      const result = await m.terminalOutput({ terminalId, sessionId: 's1' })
      expect(result.exitStatus).toEqual({ exitCode: 0, signal: null })
    })

    it('未知 terminalId 抛错', async () => {
      const m = new TerminalManager()
      await expect(
        m.terminalOutput({ terminalId: 'nonexistent', sessionId: 's1' }),
      ).rejects.toThrow('Terminal not found')
    })
  })

  describe('waitForTerminalExit', () => {
    it('等待进程退出并返回 exitCode', async () => {
      const m = new TerminalManager()
      const { terminalId } = await m.createTerminal({
        sessionId: 's1',
        command: 'echo',
      })
      exitLast(0, null)
      const r = await m.waitForTerminalExit({ terminalId, sessionId: 's1' })
      expect(r.exitCode).toBe(0)
      expect(r.signal).toBeNull()
    })

    it('运行时 error 后 exitPromise 仍 resolve，不挂起', async () => {
      const m = new TerminalManager()
      const { terminalId } = await m.createTerminal({
        sessionId: 's1',
        command: 'echo',
      })
      setTimeout(() => {
        lastChild().emit('error', Object.assign(new Error('EPIPE'), { code: 'EPIPE' }))
      }, 0)
      const r = await m.waitForTerminalExit({ terminalId, sessionId: 's1' })
      expect(r.exitCode).toBeNull()
    })
  })

  describe('killTerminal', () => {
    it('发送 SIGTERM 到进程（直接 spawn）', async () => {
      const m = new TerminalManager()
      const { terminalId } = await m.createTerminal({
        sessionId: 's1',
        command: 'sleep',
        args: ['10'],
      })
      await m.killTerminal({ terminalId, sessionId: 's1' })
      expect(lastChild().kill).toHaveBeenCalledWith('SIGTERM')
    })
  })

  describe('releaseTerminal', () => {
    it('释放后 terminalId 失效', async () => {
      const m = new TerminalManager()
      const { terminalId } = await m.createTerminal({
        sessionId: 's1',
        command: 'echo',
      })
      lastChild().kill.mockImplementation(() => {
        exitLast(null, 'SIGTERM')
        return true
      })
      await m.releaseTerminal({ terminalId, sessionId: 's1' })
      await expect(m.terminalOutput({ terminalId, sessionId: 's1' })).rejects.toThrow(
        'Terminal not found',
      )
    })

    it('已释放的 terminal 不报错', async () => {
      const m = new TerminalManager()
      const { terminalId } = await m.createTerminal({
        sessionId: 's1',
        command: 'echo',
      })
      lastChild().kill.mockImplementation(() => {
        exitLast(null, 'SIGTERM')
        return true
      })
      await m.releaseTerminal({ terminalId, sessionId: 's1' })
      await expect(m.releaseTerminal({ terminalId, sessionId: 's1' })).resolves.toEqual({})
    })
  })

  describe('shutdown', () => {
    it('清理所有 terminal', async () => {
      const m = new TerminalManager()
      const { terminalId: id1 } = await m.createTerminal({
        sessionId: 's1',
        command: 'a',
      })
      const firstChild = lastChild()
      const { terminalId: id2 } = await m.createTerminal({
        sessionId: 's1',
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
      await expect(m.terminalOutput({ terminalId: id1, sessionId: 's1' })).rejects.toThrow(
        'Terminal not found',
      )
      await expect(m.terminalOutput({ terminalId: id2, sessionId: 's1' })).rejects.toThrow(
        'Terminal not found',
      )
    })
  })

  describe('output truncation', () => {
    it('超过 outputByteLimit 时截断并标记 truncated', async () => {
      const m = new TerminalManager()
      const { terminalId } = await m.createTerminal({
        sessionId: 's1',
        command: 'cat',
        outputByteLimit: 10,
      })
      lastChild().stdout!.emit('data', Buffer.from('hello world!'))
      const r = await m.terminalOutput({ terminalId, sessionId: 's1' })
      expect(r.truncated).toBe(true)
      expect(Buffer.byteLength(r.output, 'utf8')).toBeLessThanOrEqual(14)
    })
  })

  describe('process group cleanup（真实进程）', () => {
    function countSleep(): number {
      const { execSync } = require('node:child_process')
      const out = execSync('ps -eo comm | grep "^sleep$" | wc -l || true', {
        encoding: 'utf8',
      }).trim()
      return parseInt(out, 10) || 0
    }

    it('releaseTerminal 清理整个 process group', async () => {
      useRealSpawn = true
      const baseline = countSleep()
      const manager = new TerminalManager()

      // 启动一个前台 sleep（同一 pgid，可被 process group kill 清理）
      const { terminalId } = await manager.createTerminal({
        sessionId: 's1',
        command: 'bash',
        args: ['-c', 'sleep 120'],
      })

      // 等待 sleep 启动
      await new Promise((r) => setTimeout(r, 300))
      const afterSpawn = countSleep()
      expect(afterSpawn).toBeGreaterThan(baseline)

      await manager.releaseTerminal({ terminalId, sessionId: 's1' })

      // 等待 SIGTERM grace + SIGKILL
      await new Promise((r) => setTimeout(r, 2500))
      // 清理后 sleep 进程数应回到基线
      const afterRelease = countSleep()
      expect(afterRelease).toBeLessThanOrEqual(baseline)
    }, 15000)

    it('killTerminal 清理整个 process group', async () => {
      useRealSpawn = true
      const baseline = countSleep()
      const manager = new TerminalManager()

      const { terminalId } = await manager.createTerminal({
        sessionId: 's1',
        command: 'bash',
        args: ['-c', 'sleep 120'],
      })

      await new Promise((r) => setTimeout(r, 300))
      expect(countSleep()).toBeGreaterThan(baseline)

      await manager.killTerminal({ terminalId, sessionId: 's1' })

      // killTerminal 后 terminalId 仍可用
      const outputAfterKill = await manager.terminalOutput({ terminalId, sessionId: 's1' })
      expect(outputAfterKill.exitStatus).toBeDefined()

      await new Promise((r) => setTimeout(r, 2500))
      expect(countSleep()).toBeLessThanOrEqual(baseline)
    }, 15000)

    it('killTerminal 对忽略 SIGTERM 的进程仍能终止（grace → SIGKILL）', async () => {
      useRealSpawn = true
      const { execSync } = await import('node:child_process')
      const marker = `test-ignterm-${process.pid}-${Date.now()}`
      const manager = new TerminalManager()

      // Node 进程忽略 SIGTERM，只有 SIGKILL 能终止
      const { terminalId } = await manager.createTerminal({
        sessionId: 's1',
        command: 'node',
        args: [
          '-e',
          `process.title='${marker}';process.on('SIGTERM',()=>{});setTimeout(()=>{},120000)`,
        ],
      })

      // 等待进程启动
      await new Promise((r) => setTimeout(r, 500))
      const pgrepBefore = execSync(`pgrep -f "${marker}" || true`, { encoding: 'utf8' }).trim()
      expect(pgrepBefore).toBeTruthy()

      await manager.killTerminal({ terminalId, sessionId: 's1' })

      // 等进程实际退出（SIGKILL 异步）
      await new Promise((r) => setTimeout(r, 200))
      const out = await manager.terminalOutput({ terminalId, sessionId: 's1' })
      expect(out.exitStatus).toBeDefined()

      // 等待 grace (1.5s) + buffer
      await new Promise((r) => setTimeout(r, 3000))
      const pgrepAfter = execSync(`ps -eo comm | grep "^${marker}$" || true`, {
        encoding: 'utf8',
      }).trim()
      expect(pgrepAfter).toBe('')
    }, 20000)
  })
})
