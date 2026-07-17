/**
 * TerminalManager — ACP terminal 生命周期管理
 *
 * spawn 策略：
 * - Node gate runner 先等待 cgroup attach 闸门，再 spawn 用户命令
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
import type { RuntimeResourceScope } from '../../resources/interface'
import {
  DEFAULT_OUTPUT_BYTE_LIMIT,
  KILL_GRACE_MS,
  sleep,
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

process.stdin.once('end', () => {
  const child = spawn(command, args, { stdio: 'inherit' })
  child.once('spawn', () => report({ type: 'spawned' }))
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

// ─── TerminalManager ─────────────────────────────────────────────────────

export class TerminalManager {
  private readonly terminals = new Map<string, ManagedTerminal>()
  private readonly resourceScope: RuntimeResourceScope | undefined

  /**
   * @param resourceScope 可选的 session 资源 scope。terminal 子进程由 daemon 直接
   *   spawn（ACP client handler），父进程是 daemon 而非 goose 主进程，不会继承 goose
   *   的 session cgroup，因此每个 terminal 都需单独 attach。未传时（Noop/未接入）不管控。
   */
  constructor(resourceScope?: RuntimeResourceScope) {
    this.resourceScope = resourceScope
  }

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

    // 所有 terminal 先由 Node gate runner 阻塞。attach 完成前，用户命令及其后代不会启动。
    const args = params.args ?? []
    const usesShell = args.length === 0

    const commandArgs = usesShell ? ['/bin/sh', '-c', params.command] : [params.command, ...args]
    const child = spawn(
      process.execPath,
      ['--input-type=module', '--eval', GATE_RUNNER_SCRIPT, '--', ...commandArgs],
      {
        cwd,
        env,
        stdio: ['pipe', 'pipe', 'pipe', 'pipe'],
        detached: true,
      },
    )

    // 安装监听器必须早于任何 await，避免快速失败时遗漏 output / exit。
    setupProcess(child, usesShell)

    await waitForSpawn(child)

    // P2c: terminal 子进程由 daemon 直接 spawn，不会继承 goose 主进程的 session cgroup，
    // 必须在此单独 attach。时机：waitForSpawn 成功之后、命令 fork 出孙进程之前 —— 保证
    // 该 terminal 的所有后代都落入 session cgroup。
    if (this.resourceScope && child.pid != null) {
      try {
        await this.resourceScope.attachPid(child.pid)
      } catch (err) {
        // fail-closed：attach 失败必须 kill 子进程且不登记，避免逃逸管控的 terminal
        // 长期留在 daemon cgroup。
        try {
          child.kill('SIGKILL')
        } catch {
          /* best-effort */
        }
        throw err
      }
    }

    const gateResult = waitForGateResult(child.stdio[3] as Readable | null | undefined)
    // stdin 是 gate runner 的一次性闸门；用户命令继承 EOF，与原 stdin=ignore 行为一致。
    child.stdin.end('\n')
    await gateResult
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
