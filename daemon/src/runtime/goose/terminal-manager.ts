/**
 * TerminalManager — ACP terminal 生命周期管理
 *
 * Worker 已处于 Session cgroup，ACP terminal 直接作为 Worker 子进程启动：
 * - args 为空 → 当前账户 shell -c
 * - args 非空 → 结构化 argv 直接 spawn
 *
 * 输出缓冲: Buffer + UTF-8 安全截断 + 64KB 上限
 * 进程终止: POSIX process group SIGTERM → 1.5s grace → SIGKILL
 * env 合并: { ...process.env, ...paramEnv }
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
import { resolveLoginShellExecutable } from '../../services/login-shell'
import {
  DEFAULT_OUTPUT_BYTE_LIMIT,
  KILL_GRACE_MS,
  toEnvObject,
  trimToUtf8Boundary,
  waitForSpawn,
} from './terminal-helpers'

interface ManagedTerminal {
  process: ChildProcess
  output: Buffer
  truncated: boolean
  outputByteLimit: number
  exitCode: number | null
  signal: string | null
  exitPromise: Promise<WaitForTerminalExitResponse>
  resolveExit: (response: WaitForTerminalExitResponse) => void
  settled: boolean
}

export class TerminalManager {
  private readonly terminals = new Map<string, ManagedTerminal>()

  async createTerminal(params: CreateTerminalRequest): Promise<CreateTerminalResponse> {
    const outputByteLimit =
      params.outputByteLimit && params.outputByteLimit > 0
        ? Math.round(params.outputByteLimit)
        : DEFAULT_OUTPUT_BYTE_LIMIT
    const terminalId = randomUUID()

    let resolveExit: (response: WaitForTerminalExitResponse) => void = () => {
      /* assigned before spawn */
    }
    const exitPromise = new Promise<WaitForTerminalExitResponse>((resolve) => {
      resolveExit = resolve
    })
    const terminal: ManagedTerminal = {
      process: undefined as unknown as ChildProcess,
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
    const settleExit = (exitCode: number | null, signal: string | null): void => {
      terminal.exitCode = exitCode
      terminal.signal = signal
      if (terminal.settled) return
      terminal.settled = true
      terminal.resolveExit({ exitCode, signal })
    }

    const args = params.args ?? []
    const child =
      args.length === 0
        ? spawn(
            resolveLoginShellExecutable(process.platform, process.env),
            ['-c', params.command],
            {
              cwd: params.cwd ?? process.cwd(),
              env: toEnvObject(params.env),
              detached: process.platform !== 'win32',
              stdio: ['ignore', 'pipe', 'pipe'],
            },
          )
        : spawn(params.command, args, {
            cwd: params.cwd ?? process.cwd(),
            env: toEnvObject(params.env),
            detached: process.platform !== 'win32',
            stdio: ['ignore', 'pipe', 'pipe'],
          })

    terminal.process = child
    child.stdout?.on('data', appendOutput)
    child.stderr?.on('data', appendOutput)
    child.once('exit', settleExit)
    child.on('error', () => settleExit(null, null))

    await waitForSpawn(child)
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
    return await this.getTerminal(params.terminalId).exitPromise
  }

  async killTerminal(params: KillTerminalRequest): Promise<KillTerminalResponse> {
    await this.killProcess(this.getTerminal(params.terminalId))
    return {}
  }

  async releaseTerminal(params: ReleaseTerminalRequest): Promise<ReleaseTerminalResponse> {
    const terminal = this.terminals.get(params.terminalId)
    if (!terminal) return {}
    try {
      await this.killProcess(terminal)
    } finally {
      terminal.output = Buffer.alloc(0)
      this.terminals.delete(params.terminalId)
    }
    return {}
  }

  async shutdown(): Promise<void> {
    const results = await Promise.allSettled(
      Array.from(this.terminals.keys()).map((terminalId) =>
        this.releaseTerminal({ terminalId, sessionId: 'shutdown' }),
      ),
    )
    const errors = results
      .filter((result): result is PromiseRejectedResult => result.status === 'rejected')
      .map((result) => result.reason)
    if (errors.length === 1) throw errors[0]
    if (errors.length > 1) throw new AggregateError(errors, 'Goose terminal shutdown failed')
  }

  private getTerminal(terminalId: string): ManagedTerminal {
    const terminal = this.terminals.get(terminalId)
    if (!terminal) throw new Error(`Terminal not found: ${terminalId}`)
    return terminal
  }

  private async killProcess(terminal: ManagedTerminal): Promise<void> {
    if (terminal.settled) return
    terminateProcessGroup(terminal.process, 'SIGTERM')
    if (await settlesWithin(terminal.exitPromise, KILL_GRACE_MS)) return
    terminateProcessGroup(terminal.process, 'SIGKILL')
    if (!(await settlesWithin(terminal.exitPromise, KILL_GRACE_MS))) {
      throw new Error('terminal did not exit after SIGKILL')
    }
  }
}

function terminateProcessGroup(child: ChildProcess, signal: NodeJS.Signals): void {
  if (process.platform !== 'win32' && child.pid !== undefined) {
    try {
      process.kill(-child.pid, signal)
      return
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      if (code !== 'ESRCH') throw error
    }
  }
  child.kill(signal)
}

async function settlesWithin(promise: Promise<unknown>, timeoutMs: number): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      promise.then(
        () => true,
        () => true,
      ),
      new Promise<false>((resolve) => {
        timer = setTimeout(() => resolve(false), timeoutMs)
      }),
    ])
  } finally {
    if (timer) clearTimeout(timer)
  }
}
