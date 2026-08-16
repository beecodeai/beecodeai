/** TerminalManager direct-child cleanup integration tests. */

import { randomUUID } from 'node:crypto'
import { mkdir, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { TerminalManager } from '../../../src/runtime/goose/terminal-manager'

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

describe('direct terminal child cleanup', () => {
  it('releaseTerminal 终止直接 terminal 子进程', async () => {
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

  it('killTerminal 终止直接 terminal 子进程', async () => {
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
