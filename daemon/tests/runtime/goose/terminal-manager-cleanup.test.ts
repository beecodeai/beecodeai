/**
 * TerminalManager 真实进程清理测试
 *
 * 使用真实 spawn 验证 process group 清理。
 */

import { randomUUID } from 'node:crypto'
import { mkdir, readFile, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { TerminalManager } from '../../../src/runtime/goose/terminal-manager'

// ─── 工具 ──────────────────────────────────────────────────────────────────

/** 等待条件成立，轮询间隔 50ms，默认超时 1000ms */
async function waitFor(fn: () => boolean, timeoutMs = 1000, intervalMs = 50): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!fn()) {
    if (Date.now() > deadline) {
      throw new Error(`waitFor: condition not met within ${timeoutMs}ms`)
    }
    await new Promise((r) => setTimeout(r, intervalMs))
  }
}

async function waitForValue<T>(fn: () => Promise<T | undefined>, timeoutMs = 1000): Promise<T> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() <= deadline) {
    const value = await fn()
    if (value !== undefined) return value
    await new Promise((resolve) => setTimeout(resolve, 25))
  }
  throw new Error(`waitForValue: condition not met within ${timeoutMs}ms`)
}

function processExists(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== 'ESRCH'
  }
}

function processGroupExists(pgid: number): boolean {
  try {
    process.kill(-pgid, 0)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== 'ESRCH'
  }
}

async function findGatePid(marker: string): Promise<number | undefined> {
  const { execFile } = await import('node:child_process')
  const output = await new Promise<string>((resolve, reject) => {
    execFile('ps', ['-eo', 'pid=,args='], (error, stdout) => {
      if (error) reject(error)
      else resolve(stdout)
    })
  })
  const line = output
    .split('\n')
    .find((candidate) => candidate.includes('--input-type=module') && candidate.includes(marker))
  const pid = Number.parseInt(line?.trim().split(/\s+/, 1)[0] ?? '', 10)
  return Number.isSafeInteger(pid) ? pid : undefined
}

async function getProcessGroupId(pid: number): Promise<number> {
  const { execFile } = await import('node:child_process')
  const output = await new Promise<string>((resolve, reject) => {
    execFile('ps', ['-o', 'pgid=', '-p', String(pid)], (error, stdout) => {
      if (error) reject(error)
      else resolve(stdout)
    })
  })
  const pgid = Number.parseInt(output.trim(), 10)
  if (!Number.isSafeInteger(pgid)) throw new Error(`could not resolve process group for ${pid}`)
  return pgid
}

async function findPidByCommandName(command: string): Promise<number | undefined> {
  const { execFile } = await import('node:child_process')
  const output = await new Promise<string>((resolve, reject) => {
    execFile('ps', ['-eo', 'pid=,comm='], (error, stdout) => {
      if (error) reject(error)
      else resolve(stdout)
    })
  })
  const line = output.split('\n').find((candidate) => candidate.trim().endsWith(command))
  const pid = Number.parseInt(line?.trim().split(/\s+/, 1)[0] ?? '', 10)
  return Number.isSafeInteger(pid) ? pid : undefined
}

function longRunningNode(marker: string, ignoreSigterm = false): string {
  return [
    `process.title = ${JSON.stringify(marker)}`,
    ...(ignoreSigterm ? ["process.on('SIGTERM', () => {})"] : []),
    'setInterval(() => {}, 1000)',
  ].join('; ')
}

// ─── 测试 ──────────────────────────────────────────────────────────────────

describe('process group cleanup（真实进程）', () => {
  it('releaseTerminal 在 gate 已退出后仍等待 command group 清空', async () => {
    const directory = join(process.cwd(), 'tmp', `terminal-registered-gate-${randomUUID()}`)
    const commandPidFile = join(directory, 'command.pid')
    const grandchildPidFile = join(directory, 'grandchild.pid')
    const marker = `reg-${randomUUID().slice(0, 8)}`
    await mkdir(directory, { recursive: true })
    const command = [
      "const { spawn } = require('node:child_process')",
      "const { writeFileSync } = require('node:fs')",
      `writeFileSync(${JSON.stringify(commandPidFile)}, String(process.pid))`,
      `const grandchild = spawn(process.execPath, ['-e', ${JSON.stringify(
        `require('node:fs').writeFileSync(${JSON.stringify(grandchildPidFile)}, String(process.pid)); setInterval(() => {}, 1000)`,
      )}], { stdio: 'ignore' })`,
      'grandchild.unref()',
      `process.title = ${JSON.stringify(marker)}`,
      'setInterval(() => {}, 1000)',
    ].join('; ')
    const manager = new TerminalManager()
    let gatePgid: number | undefined
    let commandPid: number | undefined
    let grandchildPid: number | undefined
    try {
      const { terminalId } = await manager.createTerminal({
        sessionId: 335153,
        command: process.execPath,
        args: ['-e', command],
      })
      const gatePid = await waitForValue(() => findGatePid(marker))
      commandPid = Number(
        await waitForValue(async () => {
          try {
            return (await readFile(commandPidFile, 'utf8')).trim() || undefined
          } catch {
            return undefined
          }
        }),
      )
      grandchildPid = Number(
        await waitForValue(async () => {
          try {
            return (await readFile(grandchildPidFile, 'utf8')).trim() || undefined
          } catch {
            return undefined
          }
        }),
      )
      gatePgid = await getProcessGroupId(gatePid)
      expect(await getProcessGroupId(commandPid)).toBe(gatePgid)
      expect(await getProcessGroupId(grandchildPid)).toBe(gatePgid)

      process.kill(gatePid, 'SIGKILL')
      await waitFor(() => !processExists(gatePid))
      expect(processExists(commandPid)).toBe(true)
      expect(processExists(grandchildPid)).toBe(true)
      expect(processGroupExists(gatePgid)).toBe(true)

      await manager.releaseTerminal({ terminalId, sessionId: 335153 })
      expect(processExists(commandPid)).toBe(false)
      expect(processExists(grandchildPid)).toBe(false)
      expect(processGroupExists(gatePgid)).toBe(false)
    } finally {
      await manager.shutdown().catch(() => undefined)
      if (gatePgid && processGroupExists(gatePgid)) process.kill(-gatePgid, 'SIGKILL')
      await rm(directory, { recursive: true, force: true })
    }
  }, 15_000)

  it('gate 在 ACK 前退出时清理已 fork 的 command 与孙进程', async () => {
    const directory = join(process.cwd(), 'tmp', `terminal-gate-ack-${randomUUID()}`)
    const commandPidFile = join(directory, 'command.pid')
    const grandchildPidFile = join(directory, 'grandchild.pid')
    const marker = `gate-ack-${randomUUID()}`
    await mkdir(directory, { recursive: true })

    const command = [
      "const { spawn } = require('node:child_process')",
      "const { writeFileSync } = require('node:fs')",
      `writeFileSync(${JSON.stringify(commandPidFile)}, String(process.pid))`,
      `const grandchild = spawn(process.execPath, ['-e', ${JSON.stringify(
        `require('node:fs').writeFileSync(${JSON.stringify(grandchildPidFile)}, String(process.pid)); setInterval(() => {}, 1000)`,
      )}], { stdio: 'ignore' })`,
      'grandchild.unref()',
      `process.title = ${JSON.stringify(marker)}`,
      'setInterval(() => {}, 1000)',
    ].join('; ')
    const manager = new TerminalManager({ gateAckDelayMs: 2_000 })
    let gatePid: number | undefined
    let gatePgid: number | undefined
    let commandPid: number | undefined
    let grandchildPid: number | undefined

    try {
      const creating = manager.createTerminal({
        sessionId: 335153,
        command: process.execPath,
        args: ['-e', command],
      })
      gatePid = await waitForValue(() => findGatePid(marker))
      commandPid = Number(
        await waitForValue(async () => {
          try {
            return (await readFile(commandPidFile, 'utf8')).trim() || undefined
          } catch {
            return undefined
          }
        }),
      )
      grandchildPid = Number(
        await waitForValue(async () => {
          try {
            return (await readFile(grandchildPidFile, 'utf8')).trim() || undefined
          } catch {
            return undefined
          }
        }),
      )

      const [resolvedGatePgid, commandPgid, grandchildPgid] = await Promise.all([
        getProcessGroupId(gatePid),
        getProcessGroupId(commandPid),
        getProcessGroupId(grandchildPid),
      ])
      gatePgid = resolvedGatePgid
      expect(commandPgid).toBe(gatePgid)
      expect(grandchildPgid).toBe(gatePgid)

      // Only kill the gate leader. The command group must remain alive until the manager's
      // unregistered-terminal cleanup observes the failed control stream and owns its teardown.
      process.kill(gatePid, 'SIGKILL')
      expect(processExists(commandPid)).toBe(true)
      expect(processExists(grandchildPid)).toBe(true)

      await expect(creating).rejects.toThrow('Terminal gate closed before spawning command')
      await waitFor(() => !processExists(commandPid!) && !processExists(grandchildPid!), 5_000)
      await expect(manager.shutdown()).resolves.toBeUndefined()
    } finally {
      if (gatePgid) {
        try {
          process.kill(-gatePgid, 'SIGKILL')
        } catch {
          // The manager's failure cleanup owns the normal path; ESRCH is expected after it wins.
        }
      }
      if (commandPid || grandchildPid) {
        await waitFor(
          () =>
            (!commandPid || !processExists(commandPid)) &&
            (!grandchildPid || !processExists(grandchildPid)),
          5_000,
        )
      }
      await rm(directory, { recursive: true, force: true })
    }
  }, 15_000)

  it('releaseTerminal 清理整个 process group', async () => {
    const manager = new TerminalManager()
    const marker = `rel-${randomUUID().slice(0, 8)}`
    let pid: number | undefined
    try {
      const { terminalId } = await manager.createTerminal({
        sessionId: 335153,
        command: process.execPath,
        args: ['-e', longRunningNode(marker)],
      })
      pid = await waitForValue(() => findPidByCommandName(marker))
      await manager.releaseTerminal({ terminalId, sessionId: 335153 })
      expect(processExists(pid)).toBe(false)
    } finally {
      await manager.shutdown().catch(() => undefined)
      if (pid && processExists(pid)) process.kill(pid, 'SIGKILL')
    }
  }, 15000)

  it('killTerminal 清理整个 process group', async () => {
    const manager = new TerminalManager()
    const marker = `kil-${randomUUID().slice(0, 8)}`
    let pid: number | undefined
    try {
      const { terminalId } = await manager.createTerminal({
        sessionId: 335153,
        command: process.execPath,
        args: ['-e', longRunningNode(marker)],
      })
      pid = await waitForValue(() => findPidByCommandName(marker))
      await manager.killTerminal({ terminalId, sessionId: 335153 })
      await new Promise((r) => setTimeout(r, 200))
      const out = await manager.terminalOutput({ terminalId, sessionId: 335153 })
      expect(out.exitStatus).toBeDefined()
      expect(processExists(pid)).toBe(false)
    } finally {
      await manager.shutdown().catch(() => undefined)
      if (pid && processExists(pid)) process.kill(pid, 'SIGKILL')
    }
  }, 15000)

  it('killTerminal 对忽略 SIGTERM 的进程仍能终止（grace → SIGKILL）', async () => {
    const marker = `ign-${randomUUID().slice(0, 8)}`
    const manager = new TerminalManager()
    let pid: number | undefined
    try {
      const { terminalId } = await manager.createTerminal({
        sessionId: 335153,
        command: process.execPath,
        args: ['-e', longRunningNode(marker, true)],
      })
      pid = await waitForValue(() => findPidByCommandName(marker))
      await manager.killTerminal({ terminalId, sessionId: 335153 })
      const out = await manager.terminalOutput({ terminalId, sessionId: 335153 })
      expect(out.exitStatus).toBeDefined()
      expect(processExists(pid)).toBe(false)
    } finally {
      await manager.shutdown().catch(() => undefined)
      if (pid && processExists(pid)) process.kill(pid, 'SIGKILL')
    }
  }, 20000)

  it('SIGKILL 后 waitForTerminalExit 返回 {exitCode:null, signal:SIGKILL}', async () => {
    const directory = join(process.cwd(), 'tmp', `terminal-sigkill-exit-${randomUUID()}`)
    await mkdir(directory, { recursive: true })
    const marker = `sk-${randomUUID().slice(0, 8)}`
    const manager = new TerminalManager()
    let pid: number | undefined
    try {
      const { terminalId } = await manager.createTerminal({
        sessionId: 335153,
        command: process.execPath,
        args: ['-e', longRunningNode(marker)],
      })
      pid = await waitForValue(() => findPidByCommandName(marker))
      expect(pid).toBeDefined()

      // SIGKILL the process
      process.kill(pid!, 'SIGKILL')

      // waitForTerminalExit should return signal=SIGKILL
      const exitResult = await manager.waitForTerminalExit({ terminalId, sessionId: 335153 })
      expect(exitResult.exitCode).toBeNull()
      expect(exitResult.signal).toBe('SIGKILL')

      // terminalOutput should also report signal=SIGKILL
      const out = await manager.terminalOutput({ terminalId, sessionId: 335153 })
      expect(out.exitStatus).toBeDefined()
      expect(out.exitStatus!.exitCode).toBeNull()
      expect(out.exitStatus!.signal).toBe('SIGKILL')
    } finally {
      await manager.shutdown().catch(() => undefined)
      if (pid && processExists(pid)) process.kill(pid, 'SIGKILL')
      await rm(directory, { recursive: true, force: true })
    }
  }, 10_000)
})
