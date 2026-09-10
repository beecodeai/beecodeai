import type { ChildProcess, SpawnOptions } from 'node:child_process'
import { accessSync, constants } from 'node:fs'

const FORWARDED_SIGNALS = ['SIGINT', 'SIGTERM', 'SIGHUP'] as const

export interface WorkerGateArguments {
  sessionId: number
  workerInstanceId: string
  daemonBaseUrl: string
  command: string[]
}

export interface WorkerGateExit {
  exitCode: number | null
  signal: NodeJS.Signals | null
}

interface WorkerGateChild {
  kill(signal?: NodeJS.Signals | number): boolean
  once(event: 'exit', listener: (code: number | null, signal: NodeJS.Signals | null) => void): this
  once(event: 'error', listener: (error: Error) => void): this
}

interface SignalProcess {
  on(signal: NodeJS.Signals, listener: () => void): unknown
  off(signal: NodeJS.Signals, listener: () => void): unknown
}

interface RunWorkerGateOptions extends WorkerGateArguments {
  pid: number
  env: NodeJS.ProcessEnv
  fetchImpl: typeof fetch
  spawnWorker(file: string, args: string[], options: SpawnOptions): WorkerGateChild
  execWorker?(file: string, args: string[], env: NodeJS.ProcessEnv): Promise<WorkerGateExit>
  addSignalListener?(signal: NodeJS.Signals, listener: () => void): void
  removeSignalListener?(signal: NodeJS.Signals, listener: () => void): void
}

function parsePositiveId(value: string): number {
  const id = Number(value)
  if (!Number.isSafeInteger(id) || id <= 0) throw new Error('session ID must be a positive integer')
  return id
}

export function parseWorkerGateArgs(argv: string[]): WorkerGateArguments {
  const separator = argv.indexOf('--')
  if (separator < 0 || separator === argv.length - 1) {
    throw new Error('worker gate requires a command after --')
  }
  const options = argv.slice(0, separator)
  return {
    sessionId: parsePositiveId(requiredOption(options, '--session-id')),
    workerInstanceId: requiredOption(options, '--worker-instance-id'),
    daemonBaseUrl: requiredOption(options, '--daemon-url'),
    command: argv.slice(separator + 1),
  }
}

export async function runWorkerGate(options: RunWorkerGateOptions): Promise<WorkerGateExit> {
  const response = await options.fetchImpl(
    `${options.daemonBaseUrl.replace(/\/$/, '')}/api/daemon/runtimeWorker/attach`,
    {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        sessionId: options.sessionId,
        workerInstanceId: options.workerInstanceId,
        pid: options.pid,
      }),
      signal: AbortSignal.timeout(10_000),
    },
  )
  if (!response.ok) {
    const responseText = await response.text()
    let responseBody: unknown
    try {
      responseBody = responseText === '' ? null : JSON.parse(responseText)
    } catch {
      responseBody = null
    }
    if (
      responseBody &&
      typeof responseBody === 'object' &&
      typeof (responseBody as { code?: unknown }).code === 'string' &&
      typeof (responseBody as { message?: unknown }).message === 'string'
    ) {
      const error = responseBody as { code: string; message: string }
      throw new Error(`runtime Worker attach failed: ${error.code}: ${error.message}`)
    }
    throw new Error(`runtime Worker attach failed with HTTP ${response.status}: ${responseText}`)
  }
  const [executable, ...args] = options.command
  try {
    accessSync(executable!, constants.X_OK)
  } catch (error) {
    throw new Error(`worker executable is not executable: ${executable}`, { cause: error })
  }

  if (process.platform !== 'win32' && options.execWorker) {
    return options.execWorker(executable!, args, options.env)
  }
  const child = options.spawnWorker(executable!, args, {
    env: options.env,
    stdio: 'inherit',
  })
  // Bun 1.4 adds a memoryPressure overload that hides Node's signal overloads.
  const signalProcess = process as unknown as SignalProcess
  const addSignalListener = options.addSignalListener ?? signalProcess.on.bind(signalProcess)
  const removeSignalListener = options.removeSignalListener ?? signalProcess.off.bind(signalProcess)
  const forwarders = new Map<NodeJS.Signals, () => void>()
  for (const signal of FORWARDED_SIGNALS) {
    const forward = () => child.kill(signal)
    forwarders.set(signal, forward)
    addSignalListener(signal, forward)
  }

  try {
    return await new Promise<WorkerGateExit>((resolve, reject) => {
      child.once('error', reject)
      child.once('exit', (exitCode, signal) => resolve({ exitCode, signal }))
    })
  } finally {
    for (const [signal, forward] of forwarders) removeSignalListener(signal, forward)
  }
}

function requiredOption(argv: string[], name: string): string {
  const index = argv.indexOf(name)
  const value = index >= 0 ? argv[index + 1] : undefined
  if (!value) throw new Error(`missing ${name}`)
  return value
}

export type { ChildProcess }
