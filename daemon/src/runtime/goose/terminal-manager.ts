/**
 * TerminalManager — ACP terminal 生命周期管理
 *
 * spawn 策略：
 * - Node gate runner 在 Worker 已加入 session cgroup 后再 spawn 用户命令
 * - args 为空 → 完整 shell 命令 → /bin/sh -c
 * - args 非空 → 结构化 argv 直接传给 Node spawn，不经 shell 解析
 *
 * 输出缓冲: Buffer + UTF-8 安全截断 + 64KB 上限
 * 进程终止: process group SIGTERM → 1.5s grace → SIGKILL
 * env 合并: { ...process.env, ...paramEnv }
 */

import type { ChildProcess } from 'node:child_process'
import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import type { Readable } from 'node:stream'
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
  KILL_GRACE_MS,
  toEnvObject,
  trimToUtf8Boundary,
  waitForSpawn,
} from './terminal-helpers'

/**
 * Node gate runner：等待 stdin EOF 后才 spawn 用户命令，并在 fd 3 回传真实 spawn 结果。
 * 使用 Node spawn 而非 shell exec，保留 shebang / loader 等所有 execve 错误语义。
 */
const GATE_RUNNER_SCRIPT = `
import { spawn } from 'node:child_process'
import { writeSync } from 'node:fs'

const [command, ...args] = process.argv.slice(1)
const report = (message) => writeSync(3, JSON.stringify(message) + '\\n')
const { BEECODEAI_INTERNAL_GATE_ACK_DELAY_MS: rawAckDelayMs, ...commandEnv } = process.env
const ackDelayMs = Number.parseInt(rawAckDelayMs ?? '0', 10)

process.stdin.once('end', () => {
  const child = spawn(command, args, { stdio: 'inherit', env: commandEnv })
  child.once('spawn', () => {
    if (Number.isFinite(ackDelayMs) && ackDelayMs > 0) {
      setTimeout(() => report({ type: 'spawned' }), ackDelayMs)
    } else {
      report({ type: 'spawned' })
    }
  })
  child.once('error', (err) => {
    report({ type: 'error', code: err.code, message: err.message })
    process.exitCode = 1
  })
  child.once('exit', (code, signal) => {
    if (signal) process.kill(process.pid, signal)
    else process.exitCode = code ?? 1
  })
})
process.stdin.resume()
`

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

export interface TerminalManagerOptions {
  /** Internal real-process test seam; production sessions never delay the gate acknowledgement. */
  gateAckDelayMs?: number
}

// ─── TerminalManager ─────────────────────────────────────────────────────

export class TerminalManager {
  private readonly terminals = new Map<string, ManagedTerminal>()

  constructor(private readonly opts: TerminalManagerOptions = {}) {}

  async createTerminal(params: CreateTerminalRequest): Promise<CreateTerminalResponse> {
    const outputByteLimit =
      params.outputByteLimit && params.outputByteLimit > 0
        ? Math.round(params.outputByteLimit)
        : DEFAULT_OUTPUT_BYTE_LIMIT

    const env = toEnvObject(params.env)
    // This is an internal test-only gate control. Never inherit it from the Worker or ACP env.
    const { BEECODEAI_INTERNAL_GATE_ACK_DELAY_MS: _externalGateAckDelay, ...gateEnv } = env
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

    // Worker root 已在 session scope；gate runner 仅延迟命令启动并报告 exec 结果。
    const args = params.args ?? []
    const usesShell = args.length === 0

    const commandArgs = usesShell ? ['/bin/sh', '-c', params.command] : [params.command, ...args]
    const child = spawn(
      process.execPath,
      ['--input-type=module', '--eval', GATE_RUNNER_SCRIPT, '--', ...commandArgs],
      {
        cwd,
        env:
          this.opts.gateAckDelayMs && this.opts.gateAckDelayMs > 0
            ? {
                ...gateEnv,
                BEECODEAI_INTERNAL_GATE_ACK_DELAY_MS: String(this.opts.gateAckDelayMs),
              }
            : gateEnv,
        stdio: ['pipe', 'pipe', 'pipe', 'pipe'],
        detached: true,
      },
    )

    // 安装监听器必须早于任何 await，避免快速失败时遗漏 output / exit。
    setupProcess(child, usesShell)

    try {
      await waitForSpawn(child)
    } catch (spawnError) {
      // Spawn failed before gate even started; kill the child process group.
      try {
        await terminateUnregisteredTerminal(terminal)
      } catch (cleanupError) {
        throw new AggregateError(
          [spawnError, cleanupError],
          'Terminal spawn failed and cleanup failed',
        )
      }
      throw spawnError
    }

    const gateResult = waitForGateResult(child.stdio[3] as Readable | null | undefined)
    // stdin 是 gate runner 的一次性闸门；用户命令继承 EOF，与原 stdin=ignore 行为一致。
    child.stdin.end('\n')
    try {
      await gateResult
    } catch (gateError) {
      // Gate ACK failed (gate runner exited before forking command, control fd error, etc.)
      // The gate may have already forked a command that is still running in the process group.
      try {
        await terminateUnregisteredTerminal(terminal)
      } catch (cleanupError) {
        throw new AggregateError(
          [gateError, cleanupError],
          'Terminal gate failed and cleanup failed',
        )
      }
      throw gateError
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
    } finally {
      terminal.output = Buffer.alloc(0)
      this.terminals.delete(params.terminalId)
    }
    return {}
  }

  async shutdown(): Promise<void> {
    const ids = Array.from(this.terminals.keys())
    const results = await Promise.allSettled(
      ids.map((terminalId) => this.releaseTerminal({ terminalId, sessionId: 'shutdown' })),
    )
    const errors = results
      .filter((result): result is PromiseRejectedResult => result.status === 'rejected')
      .map((result) => result.reason)
    if (errors.length === 1) throw errors[0]
    if (errors.length > 1) throw new AggregateError(errors, 'Goose terminal shutdown failed')
  }

  // ─── private ──────────────────────────────────────────────────────────

  private getTerminal(terminalId: string): ManagedTerminal {
    const terminal = this.terminals.get(terminalId)
    if (!terminal) throw new Error(`Terminal not found: ${terminalId}`)
    return terminal
  }

  private async killProcess(terminal: ManagedTerminal): Promise<void> {
    if (terminal.pid) {
      this.signalProcessGroup(terminal, 'SIGTERM')
      if (await waitForProcessGroupExit(terminal.pid, KILL_GRACE_MS)) return
      this.signalProcessGroup(terminal, 'SIGKILL')
      if (!(await waitForProcessGroupExit(terminal.pid, KILL_GRACE_MS))) {
        throw new Error(`terminal process group ${terminal.pid} did not exit after SIGKILL`)
      }
      return
    }
    this.signalProcessGroup(terminal, 'SIGTERM')
    const exitedAfterTerm = await settlesWithin(terminal.exitPromise, KILL_GRACE_MS)
    if (exitedAfterTerm) return
    this.signalProcessGroup(terminal, 'SIGKILL')
    if (!(await settlesWithin(terminal.exitPromise, KILL_GRACE_MS))) {
      throw new Error('terminal did not exit after SIGKILL')
    }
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

function waitForGateResult(stream: Readable | null | undefined): Promise<void> {
  if (!stream) return Promise.reject(new Error('Terminal gate control stream is unavailable'))

  return new Promise((resolve, reject) => {
    let buffer = ''
    const cleanup = (): void => {
      stream.off('data', onData)
      stream.off('end', onEnd)
      stream.off('error', onError)
    }
    const fail = (error: Error): void => {
      cleanup()
      reject(error)
    }
    const onData = (chunk: Buffer | string): void => {
      buffer += chunk.toString()
      const newline = buffer.indexOf('\n')
      if (newline < 0) return
      const line = buffer.slice(0, newline)
      try {
        const result = JSON.parse(line) as { type?: string; code?: string; message?: string }
        if (result.type === 'spawned') {
          cleanup()
          resolve()
          return
        }
        if (result.type === 'error') {
          const error = Object.assign(
            new Error(result.message ?? 'Terminal command failed to spawn'),
            {
              code: result.code,
            },
          )
          fail(error)
          return
        }
        fail(new Error('Terminal gate returned an invalid result'))
      } catch (err) {
        fail(err instanceof Error ? err : new Error(String(err)))
      }
    }
    const onEnd = (): void => fail(new Error('Terminal gate closed before spawning command'))
    const onError = (err: Error): void => fail(err)

    stream.on('data', onData)
    stream.once('end', onEnd)
    stream.once('error', onError)
  })
}
async function terminateUnregisteredTerminal(terminal: ManagedTerminal): Promise<void> {
  if (!terminal.pid) {
    if (terminal.settled) return
    signalProcessGroup(terminal, 'SIGTERM')
    if (await settlesWithin(terminal.exitPromise, KILL_GRACE_MS)) return
    signalProcessGroup(terminal, 'SIGKILL')
    if (!(await settlesWithin(terminal.exitPromise, KILL_GRACE_MS))) {
      throw new Error('unregistered terminal did not exit after SIGKILL')
    }
    return
  }
  signalProcessGroup(terminal, 'SIGTERM')
  if (await waitForProcessGroupExit(terminal.pid, KILL_GRACE_MS)) return
  signalProcessGroup(terminal, 'SIGKILL')
  if (!(await waitForProcessGroupExit(terminal.pid, KILL_GRACE_MS))) {
    throw new Error('unregistered terminal process group did not exit after SIGKILL')
  }
}

async function waitForProcessGroupExit(pgid: number, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (!processGroupExists(pgid)) return true
    await new Promise<void>((resolve) => setTimeout(resolve, 25))
  }
  return !processGroupExists(pgid)
}

function processGroupExists(pgid: number): boolean {
  try {
    process.kill(-pgid, 0)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== 'ESRCH'
  }
}

function signalProcessGroup(terminal: ManagedTerminal, sig: NodeJS.Signals): void {
  const pgid = terminal.pid
  if (pgid) {
    try {
      process.kill(-pgid, sig)
      return
    } catch {
      // Fall through to the direct child when the group has already exited.
    }
  }
  try {
    terminal.process.kill(sig)
  } catch {
    /* best effort */
  }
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
