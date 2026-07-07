/**
 * TerminalManager — ACP terminal 生命周期管理
 *
 * 参考 acpx TerminalManager (MIT License) 的实现模式：
 * - spawn: 直接 spawn → ENOENT 时 /bin/sh -c fallback
 * - 输出缓冲: Buffer + UTF-8 安全截断 + 64KB 上限
 * - 进程终止: process group SIGTERM → 1.5s grace → SIGKILL
 * - env 合并: { ...process.env, ...paramEnv }
 */

import type { ChildProcess } from 'node:child_process'
import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'

import type {
  CreateTerminalRequest,
  CreateTerminalResponse,
  KillTerminalRequest,
  KillTerminalResponse,
  ReleaseTerminalRequest,
  ReleaseTerminalResponse,
  TerminalOutputRequest,
  TerminalOutputResponse,
  WaitForTerminalExitRequest,
  WaitForTerminalExitResponse,
} from '@agentclientprotocol/sdk'
import {
  DEFAULT_OUTPUT_BYTE_LIMIT,
  isNotFoundError,
  KILL_GRACE_MS,
  sleep,
  toCommandLine,
  toEnvObject,
  trimToUtf8Boundary,
  waitForSpawn,
} from './terminal-helpers'

// ─── 类型 ────────────────────────────────────────────────────────────────

interface ManagedTerminal {
  process: ChildProcess
  usesShell: boolean
  pid: number | undefined
  output: Buffer
  truncated: boolean
  outputByteLimit: number
  exitCode: number | null
  signal: string | null
  exitPromise: Promise<WaitForTerminalExitResponse>
  resolveExit: (response: WaitForTerminalExitResponse) => void
  settled: boolean
}

// ─── TerminalManager ─────────────────────────────────────────────────────

export class TerminalManager {
  private readonly terminals = new Map<string, ManagedTerminal>()

  async createTerminal(params: CreateTerminalRequest): Promise<CreateTerminalResponse> {
    const outputByteLimit =
      params.outputByteLimit && params.outputByteLimit > 0
        ? Math.round(params.outputByteLimit)
        : DEFAULT_OUTPUT_BYTE_LIMIT

    const env = toEnvObject(params.env)
    const cwd = params.cwd ?? process.cwd()
    const terminalId = randomUUID()

    let resolveExit: (response: WaitForTerminalExitResponse) => void = () => {
      /* assigned below before any await */
    }
    const exitPromise = new Promise<WaitForTerminalExitResponse>((resolve) => {
      resolveExit = resolve
    })

    const terminal: ManagedTerminal = {
      process: undefined as unknown as ChildProcess,
      usesShell: false,
      pid: undefined,
      output: Buffer.alloc(0),
      truncated: false,
      outputByteLimit,
      exitCode: null,
      signal: null,
      exitPromise,
      resolveExit,
      settled: false,
    }

    const appendOutput = (chunk: Buffer | string): void => {
      const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
      if (bytes.length === 0) return
      terminal.output = Buffer.concat([terminal.output, bytes])
      if (terminal.output.length > terminal.outputByteLimit) {
        terminal.output = trimToUtf8Boundary(terminal.output, terminal.outputByteLimit)
        terminal.truncated = true
      }
    }

    const settleExit = (exitCode: number | null, signal_: string | null): void => {
      terminal.exitCode = exitCode
      terminal.signal = signal_
      if (!terminal.settled) {
        terminal.settled = true
        terminal.resolveExit({ exitCode: exitCode ?? null, signal: signal_ ?? null })
      }
    }

    const setupProcess = (proc: ChildProcess, usesShell: boolean): void => {
      terminal.process = proc
      terminal.usesShell = usesShell
      terminal.pid = proc.pid ?? undefined
      proc.stdout?.on('data', appendOutput)
      proc.stderr?.on('data', appendOutput)
      proc.once('exit', settleExit)
      proc.on('error', (_err) => {
        if (!terminal.settled) settleExit(null, null)
      })
    }

    // 直接 spawn → ENOENT 时 /bin/sh -c fallback（acpx 模式）
    try {
      const child = spawn(params.command, params.args ?? [], {
        cwd,
        env,
        stdio: ['ignore', 'pipe', 'pipe'],
        detached: true,
      })
      await waitForSpawn(child)
      setupProcess(child, true)
    } catch (err) {
      if (!isNotFoundError(err)) throw err
      const commandLine = toCommandLine(params.command, params.args)
      const child = spawn('/bin/sh', ['-c', commandLine], {
        cwd,
        env,
        stdio: ['ignore', 'pipe', 'pipe'],
        detached: true,
      })
      await waitForSpawn(child)
      setupProcess(child, true)
    }

    this.terminals.set(terminalId, terminal)
    return { terminalId }
  }

  async terminalOutput(params: TerminalOutputRequest): Promise<TerminalOutputResponse> {
    const terminal = this.getTerminal(params.terminalId)
    const hasExitStatus = terminal.exitCode !== null || terminal.signal !== null
    return {
      output: terminal.output.toString('utf8'),
      truncated: terminal.truncated,
      ...(hasExitStatus
        ? { exitStatus: { exitCode: terminal.exitCode, signal: terminal.signal } }
        : {}),
    }
  }

  async waitForTerminalExit(
    params: WaitForTerminalExitRequest,
  ): Promise<WaitForTerminalExitResponse> {
    const terminal = this.getTerminal(params.terminalId)
    return await terminal.exitPromise
  }

  async killTerminal(params: KillTerminalRequest): Promise<KillTerminalResponse> {
    const terminal = this.getTerminal(params.terminalId)
    await this.killProcess(terminal)
    return {}
  }

  async releaseTerminal(params: ReleaseTerminalRequest): Promise<ReleaseTerminalResponse> {
    const terminal = this.terminals.get(params.terminalId)
    if (!terminal) return {}
    try {
      await this.killProcess(terminal)
      await terminal.exitPromise.catch(() => {
        /* best-effort */
      })
    } finally {
      terminal.output = Buffer.alloc(0)
      this.terminals.delete(params.terminalId)
    }
    return {}
  }

  async shutdown(): Promise<void> {
    const ids = Array.from(this.terminals.keys())
    for (const terminalId of ids) {
      await this.releaseTerminal({ terminalId, sessionId: 'shutdown' })
    }
  }

  // ─── private ──────────────────────────────────────────────────────────

  private getTerminal(terminalId: string): ManagedTerminal {
    const terminal = this.terminals.get(terminalId)
    if (!terminal) throw new Error(`Terminal not found: ${terminalId}`)
    return terminal
  }

  private async killProcess(terminal: ManagedTerminal): Promise<void> {
    this.signalProcessGroup(terminal, 'SIGTERM')
    const exitedAfterTerm = await Promise.race([
      terminal.exitPromise.then(() => true),
      sleep(KILL_GRACE_MS).then(() => false),
    ])
    if (exitedAfterTerm) {
      this.signalProcessGroup(terminal, 'SIGKILL')
      return
    }
    this.signalProcessGroup(terminal, 'SIGKILL')
  }

  private signalProcessGroup(terminal: ManagedTerminal, sig: NodeJS.Signals): void {
    const pgid = terminal.pid
    if (pgid) {
      try {
        process.kill(-pgid, sig)
      } catch {
        try {
          terminal.process.kill(sig)
        } catch {
          /* best effort */
        }
      }
    } else {
      try {
        terminal.process.kill(sig)
      } catch {
        /* best effort */
      }
    }
  }
}
