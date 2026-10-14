import type { ChildProcess } from 'node:child_process'
import { spawn } from 'node:child_process'
import { win32 } from 'node:path'
import { resolveNodeScriptEntry } from '../external-product'
import {
  terminateDeepSeekHarnessProcess,
  withDeepSeekHarnessInitializeTimeout,
} from './process-cleanup'
import { DeepSeekHarnessCapabilityError, DeepSeekHarnessRpcError } from './rpc'

export interface DeepSeekHarnessNotification {
  method: string
  params: Record<string, unknown>
}

export type DeepSeekHarnessNotificationHandler = (notification: DeepSeekHarnessNotification) => void

export interface DeepSeekHarnessConnection {
  client: DeepSeekHarnessClient
  proc: ChildProcess
}

/**
 * Minimal JSON-RPC 2.0 / NDJSON client for the BeeCodeAI-owned DSH surface.
 *
 * Stdout carries protocol frames only. Requests are keyed by numeric id;
 * method-only frames are notifications (session.event / session.status /
 * input.consumed / session.created). Process death rejects every in-flight
 * request and notifies the close listener exactly once.
 */
export class DeepSeekHarnessClient {
  private readonly proc: ChildProcess
  private nextId = 1
  private readonly pending = new Map<
    number,
    { resolve: (value: Record<string, unknown>) => void; reject: (error: Error) => void }
  >()
  private notificationHandler: DeepSeekHarnessNotificationHandler | undefined
  private closeHandler: ((error: Error | undefined) => void) | undefined
  private closedError: Error | undefined
  private closeNotified = false
  private buffer = ''

  constructor(proc: ChildProcess) {
    this.proc = proc
    proc.stdout?.on('data', (chunk: Buffer | string) => {
      this.onData(String(chunk))
    })
    proc.on('error', (error) => {
      this.close(new Error(`dsh 进程错误：${error.message}`))
    })
    proc.on('exit', (code, signal) => {
      this.close(new Error(`dsh 进程退出：code=${code ?? 'null'} signal=${signal ?? 'null'}`))
    })
  }

  onNotification(handler: DeepSeekHarnessNotificationHandler): void {
    this.notificationHandler = handler
  }

  onClose(handler: (error: Error | undefined) => void): void {
    this.closeHandler = handler
    if (this.closeNotified) handler(this.closedError)
  }

  request(method: string, params: Record<string, unknown> = {}): Promise<Record<string, unknown>> {
    if (this.closedError) return Promise.reject(this.closedError)
    const id = this.nextId++
    return new Promise<Record<string, unknown>>((resolve, reject) => {
      this.pending.set(id, { resolve, reject })
      this.write({ jsonrpc: '2.0', id, method, params })
    })
  }

  private write(frame: Record<string, unknown>): void {
    this.proc.stdin?.write(`${JSON.stringify(frame)}\n`)
  }

  private onData(chunk: string): void {
    this.buffer += chunk
    let index = this.buffer.indexOf('\n')
    while (index >= 0) {
      const line = this.buffer.slice(0, index).trim()
      this.buffer = this.buffer.slice(index + 1)
      if (line.length > 0) this.onLine(line)
      index = this.buffer.indexOf('\n')
    }
  }

  private onLine(line: string): void {
    let frame: unknown
    try {
      frame = JSON.parse(line)
    } catch {
      return
    }
    if (frame === null || typeof frame !== 'object') return
    const record = frame as Record<string, unknown>
    if (typeof record.id === 'number') {
      const entry = this.pending.get(record.id)
      if (entry === undefined) return
      this.pending.delete(record.id)
      const error = record.error as
        | { code?: unknown; message?: unknown; data?: unknown }
        | undefined
      if (error !== undefined && error !== null) {
        entry.reject(
          new DeepSeekHarnessRpcError(
            typeof error.code === 'number' ? error.code : -32000,
            typeof error.message === 'string' ? error.message : 'DeepSeek Harness RPC error',
            error.data,
          ),
        )
        return
      }
      const result = record.result
      entry.resolve(
        result !== null && typeof result === 'object' ? (result as Record<string, unknown>) : {},
      )
      return
    }
    if (typeof record.method === 'string') {
      const params =
        record.params !== null && typeof record.params === 'object'
          ? (record.params as Record<string, unknown>)
          : {}
      this.notificationHandler?.({ method: record.method, params })
    }
  }

  private close(error: Error | undefined): void {
    if (this.closeNotified) return
    this.closeNotified = true
    this.closedError = error
    for (const entry of this.pending.values()) entry.reject(error ?? new Error('dsh 客户端已关闭'))
    this.pending.clear()
    this.closeHandler?.(error)
  }
}

export function buildDeepSeekHarnessSpawnOptions(options: {
  env: Readonly<Record<string, string>>
  workdir: string
  executable: string
  nodeExecutable: string
  patchPath: string
  /** Builtin mode omits it; DSH uses its own profile credentials. */
  apiKey?: string
}): {
  executable: string
  args: string[]
  cwd: string
  env: Record<string, string>
} {
  const extension = win32.extname(options.executable).toLowerCase()
  const isWindowsNpmShim = extension === '.cmd' || extension === '.bat'
  const args = ['--profile', 'acp', '--patch', options.patchPath]
  // dsh's bin is a `#!/usr/bin/env node` script. Start it with the engine Node
  // explicitly so the task workdir's PATH (.mise.toml project Node) cannot
  // hijack the shebang. Windows keeps the npm .cmd shim's known JS entry.
  const entry = isWindowsNpmShim
    ? win32.join(
        win32.dirname(options.executable),
        'node_modules',
        '@deepseek-ai',
        'dsh',
        'lib',
        'bin.js',
      )
    : resolveNodeScriptEntry(options.executable)
  return {
    executable: entry ? options.nodeExecutable : options.executable,
    args: entry ? [entry, ...args] : args,
    cwd: options.workdir,
    env: {
      ...options.env,
      ...(options.apiKey ? { DSH_BEECODEAI_API_KEY: options.apiKey } : {}),
      DSH_TELEMETRY_DISABLED: '1',
    },
  }
}

const REQUIRED_CAPABILITIES = [
  'resume',
  'cancel',
  'steer',
  'followup',
  'events',
  'durableUserMessage',
]

export async function createDeepSeekHarnessConnection(options: {
  env: Readonly<Record<string, string>>
  workdir: string
  executable: string
  nodeExecutable: string
  patchPath: string
  apiKey?: string
  initialize?: Record<string, unknown>
}): Promise<DeepSeekHarnessConnection> {
  const spawnOptions = buildDeepSeekHarnessSpawnOptions(options)
  const proc = spawn(spawnOptions.executable, spawnOptions.args, {
    stdio: ['pipe', 'pipe', 'inherit'],
    env: spawnOptions.env,
    cwd: spawnOptions.cwd,
  })
  const spawnErrors: Error[] = []
  let rejectSpawnFailure!: (error: Error) => void
  const spawnFailure = new Promise<never>((_resolve, reject) => {
    rejectSpawnFailure = reject
  })
  const onSpawnError = (error: Error): void => {
    spawnErrors.push(error)
    rejectSpawnFailure(error)
  }
  const onSpawnExit = (code: number | null): void => {
    if (code !== null && code !== 0) {
      const error = new Error(`dsh 退出，code=${code}`)
      spawnErrors.push(error)
      rejectSpawnFailure(error)
    }
  }
  proc.on('error', onSpawnError)
  proc.on('exit', onSpawnExit)
  const client = new DeepSeekHarnessClient(proc)

  try {
    const initialized = await withDeepSeekHarnessInitializeTimeout(
      Promise.race([client.request('initialize', options.initialize ?? {}), spawnFailure]),
    )
    const capabilities = initialized.capabilities as Record<string, unknown> | undefined
    const missing =
      capabilities === undefined
        ? [...REQUIRED_CAPABILITIES]
        : REQUIRED_CAPABILITIES.filter((name) => capabilities[name] !== true)
    if (missing.length > 0) throw new DeepSeekHarnessCapabilityError(missing)
    if (proc.exitCode != null || proc.signalCode != null) {
      throw new Error(
        `dsh 在初始化阶段退出：code=${proc.exitCode ?? 'null'} signal=${proc.signalCode ?? 'null'}`,
      )
    }
    proc.off('error', onSpawnError)
    proc.off('exit', onSpawnExit)
    return { client, proc }
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error)
    const spawnDetail = spawnErrors.map((item) => item.message).join('; ')
    const primary = new Error(
      `DeepSeek Harness 运行时连接失败：${detail}${spawnDetail ? `；${spawnDetail}` : ''}`,
    )
    try {
      await terminateDeepSeekHarnessProcess(proc)
    } catch (cleanupError) {
      throw new AggregateError([primary, cleanupError], 'DeepSeek Harness 连接失败且清理失败')
    }
    throw primary
  }
}
