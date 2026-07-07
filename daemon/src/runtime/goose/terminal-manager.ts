/**
 * TerminalManager — ACP terminal 生命周期管理
 *
 * 参考 vscode-acp TerminalHandler (MIT License) 和
 * acpx TerminalManager (MIT License) 的实现模式：
 * - spawn: shell: true（vscode-acp）
 * - 输出缓冲: Buffer + UTF-8 安全截断 + 64KB 上限（acpx）
 * - 进程终止: SIGTERM → 1.5s grace → SIGKILL（acpx）
 * - env 合并: { ...process.env, ...paramEnv }
 *
 * 简化项（不需要的 acpx 功能）：
 * - 交互式权限（permission handler 已 auto-allow）
 * - process group kill（systemd KillMode=control-group）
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

    // 与 vscode-acp 一致：统一 shell: true，让 shell 解析命令
    // 无需自己处理 PATH 查找和 shell 语法 fallback
    const child = spawn(params.command, params.args ?? [], {
      cwd,
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
      shell: true,
    })

    const terminalId = randomUUID()

    let resolveExit: (response: WaitForTerminalExitResponse) => void = () => {
      /* assigned below before any await */
    }
    const exitPromise = new Promise<WaitForTerminalExitResponse>((resolve) => {
      resolveExit = resolve
    })

    const terminal: ManagedTerminal = {
      process: child,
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

    const setupProcess = (_id: string, proc: ChildProcess): void => {
      proc.stdout?.on('data', appendOutput)
      proc.stderr?.on('data', appendOutput)
      proc.once('exit', (exitCode, signal) => {
        terminal.exitCode = exitCode
        terminal.signal = signal
        if (!terminal.settled) {
          terminal.settled = true
          terminal.resolveExit({
            exitCode: exitCode ?? null,
            signal: signal ?? null,
          })
        }
      })
    }
    setupProcess(terminalId, child)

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

    try {
      terminal.process.kill('SIGTERM')
    } catch {
      // best effort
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
    if (!isRunning(terminal)) return

    try {
      terminal.process.kill('SIGTERM')
    } catch {
      return
    }

    const exitedAfterTerm = await Promise.race([
      terminal.exitPromise.then(() => true),
      sleep(KILL_GRACE_MS).then(() => false),
    ])

    if (exitedAfterTerm) return

    try {
      terminal.process.kill('SIGKILL')
    } catch {
      // best effort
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
