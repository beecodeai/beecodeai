/**
 * TerminalManager — ACP terminal 生命周期管理
 *
 * 参考 acpx TerminalManager (MIT License) 的实现模式：
 * - spawn: 直接 spawn → ENOENT 时 /bin/sh -c fallback
 * - 输出缓冲: Buffer + UTF-8 安全截断 + 64KB 上限
 * - 进程终止: process group SIGTERM → 1.5s grace → SIGKILL
 * - env 合并: { ...process.env, ...paramEnv }
 *
 * 简化项（不需要的 acpx 功能）：
 * - 交互式权限（permission handler 已 auto-allow）
 * - Windows 支持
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

// ─── 常量 ────────────────────────────────────────────────────────────────

const DEFAULT_OUTPUT_BYTE_LIMIT = 64 * 1024
const KILL_GRACE_MS = 1_500

// ─── 类型 ────────────────────────────────────────────────────────────────

interface ManagedTerminal {
  process: ChildProcess
  /** 是否通过 shell 包装（/bin/sh -c），需要 process group kill */
  usesShell: boolean
  /** 进程 pid，用于 shell 已退出后仍能清理 process group */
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

// ─── 工具函数 ────────────────────────────────────────────────────────────

/**
 * 按 UTF-8 字符边界从头部截断 buffer，确保不切断多字节字符。
 * 参考 acpx trimToUtf8Boundary()。
 */
function trimToUtf8Boundary(buffer: Buffer, limit: number): Buffer {
  if (limit <= 0) return Buffer.alloc(0)
  if (buffer.length <= limit) return buffer

  let start = buffer.length - limit
  // 跳过 continuation bytes (0b10xxxxxx)
  while (start < buffer.length && (buffer[start] & 0xc0) === 0x80) {
    start += 1
  }
  // 如果全部都是 continuation bytes（极端情况），回退到精确截断
  if (start >= buffer.length) {
    start = buffer.length - limit
  }
  return buffer.subarray(start)
}

function toEnvObject(env: CreateTerminalRequest['env']): Record<string, string> {
  if (!env || env.length === 0) return { ...process.env } as Record<string, string>

  const merged: Record<string, string> = { ...process.env } as Record<string, string>
  for (const entry of env) {
    merged[entry.name] = entry.value
  }
  return merged
}

function toCommandLine(command: string, args: string[] | undefined): string {
  if (!args || args.length === 0) return command
  return `${command} ${args.join(' ')}`
}

function isNotFoundError(err: unknown): boolean {
  return err instanceof Error && (err as NodeJS.ErrnoException).code === 'ENOENT'
}

/** 等待 spawn 成功或 reject spawn error。参考 acpx。 */
function waitForSpawn(proc: ChildProcess): Promise<void> {
  return new Promise((resolve, reject) => {
    const onSpawn = (): void => {
      proc.off('error', onError)
      resolve()
    }
    const onError = (err: Error): void => {
      proc.off('spawn', onSpawn)
      reject(err)
    }
    proc.once('spawn', onSpawn)
    proc.once('error', onError)
  })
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
      process: undefined as unknown as ChildProcess, // 在 spawn 后赋值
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
      // spawn error 后 settle exitPromise，避免 waitForTerminalExit 永久挂起
      proc.on('error', (_err) => {
        if (!terminal.settled) {
          settleExit(null, null)
        }
      })
    }

    // 策略（参考 acpx）：先直接 spawn → ENOENT 时 /bin/sh -c fallback
    // 直接 spawn 保留 argv 数组，不被 shell 破坏
    try {
      const child = spawn(params.command, params.args ?? [], {
        cwd,
        env,
        stdio: ['ignore', 'pipe', 'pipe'],
      })
      await waitForSpawn(child)
      setupProcess(child, false)
    } catch (err) {
      if (!isNotFoundError(err)) throw err

      // Shell fallback: 命令不是可执行文件，用 /bin/sh -c 包装
      // 使用 detached: true 以便 kill 时清理整个 process group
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
        ? {
            exitStatus: {
              exitCode: terminal.exitCode,
              signal: terminal.signal,
            },
          }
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
    if (!isRunning(terminal)) return {}

    if (terminal.usesShell) {
      this.signalProcessGroup(terminal, 'SIGTERM')
    } else {
      this.signalProcess(terminal, 'SIGTERM')
    }
    return {}
  }

  async releaseTerminal(params: ReleaseTerminalRequest): Promise<ReleaseTerminalResponse> {
    const terminal = this.terminals.get(params.terminalId)
    if (!terminal) return {}

    try {
      await this.killProcess(terminal)
      await terminal.exitPromise.catch(() => {
        // best-effort
      })
    } finally {
      terminal.output = Buffer.alloc(0)
      this.terminals.delete(params.terminalId)
    }
    return {}
  }

  /** 关闭所有 terminal（session 结束时调用） */
  async shutdown(): Promise<void> {
    const ids = Array.from(this.terminals.keys())
    for (const terminalId of ids) {
      await this.releaseTerminal({
        terminalId,
        sessionId: 'shutdown',
      })
    }
  }

  // ─── private ──────────────────────────────────────────────────────────

  private getTerminal(terminalId: string): ManagedTerminal {
    const terminal = this.terminals.get(terminalId)
    if (!terminal) {
      throw new Error(`Terminal not found: ${terminalId}`)
    }
    return terminal
  }

  private async killProcess(terminal: ManagedTerminal): Promise<void> {
    // shell 包装的进程：即使主进程已退出，进程组内的后台子进程可能仍存活。
    // 参考 acpx：killProcessGroup=true 时始终尝试清理 process group。
    if (terminal.usesShell) {
      this.signalProcessGroup(terminal, 'SIGTERM')
    } else {
      if (!isRunning(terminal)) return
      this.signalProcess(terminal, 'SIGTERM')
    }

    const exitedAfterTerm = await Promise.race([
      terminal.exitPromise.then(() => true),
      sleep(KILL_GRACE_MS).then(() => false),
    ])

    if (exitedAfterTerm) {
      // shell 模式下 exitPromise 可能已完成（主 shell 退出），
      // 但进程组内的后台进程可能仍在运行，需要再 SIGKILL 兜底。
      if (terminal.usesShell) {
        this.signalProcessGroup(terminal, 'SIGKILL')
      }
      return
    }

    if (terminal.usesShell) {
      this.signalProcessGroup(terminal, 'SIGKILL')
    } else {
      this.signalProcess(terminal, 'SIGKILL')
    }
  }

  /** 发送信号给直接 spawn 的进程。 */
  private signalProcess(terminal: ManagedTerminal, sig: NodeJS.Signals): void {
    try {
      terminal.process.kill(sig)
    } catch {
      // best effort
    }
  }

  /**
   * 发送信号给整个 process group（shell fallback 路径）。
   * 使用保存的 pid，即使 shell 主进程已退出也能清理 group。
   * 参考 acpx signalPosixProcessGroup()。
   */
  private signalProcessGroup(terminal: ManagedTerminal, sig: NodeJS.Signals): void {
    const pgid = terminal.pid
    if (pgid) {
      try {
        process.kill(-pgid, sig)
      } catch {
        // 进程组可能已不存在，回退到 kill pid
        try {
          terminal.process.kill(sig)
        } catch {
          // best effort
        }
      }
    } else {
      try {
        terminal.process.kill(sig)
      } catch {
        // best effort
      }
    }
  }
}

// ─── helpers ─────────────────────────────────────────────────────────────

function isRunning(terminal: ManagedTerminal): boolean {
  return terminal.exitCode === null && terminal.signal === null && !terminal.settled
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}
