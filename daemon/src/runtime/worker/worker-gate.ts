import { accessSync, constants } from 'node:fs'

export interface WorkerGateArguments {
  sessionId: number
  daemonBaseUrl: string
  command: string[]
}

interface RunWorkerGateOptions extends WorkerGateArguments {
  pid: number
  env: NodeJS.ProcessEnv
  fetchImpl: typeof fetch
  execve(file: string, args: string[], env: NodeJS.ProcessEnv): never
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
    daemonBaseUrl: requiredOption(options, '--daemon-url'),
    command: argv.slice(separator + 1),
  }
}

export async function runWorkerGate(options: RunWorkerGateOptions): Promise<never> {
  const response = await options.fetchImpl(
    `${options.daemonBaseUrl.replace(/\/$/, '')}/api/daemon/runtimeWorker/attach`,
    {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ sessionId: options.sessionId, pid: options.pid }),
      signal: AbortSignal.timeout(10_000),
    },
  )
  if (!response.ok) {
    throw new Error(
      `runtime Worker attach failed with HTTP ${response.status}: ${await response.text()}`,
    )
  }
  const [executable] = options.command
  try {
    accessSync(executable!, constants.X_OK)
  } catch (error) {
    throw new Error(`worker executable is not executable: ${executable}`, { cause: error })
  }
  return options.execve(executable!, options.command, options.env)
}

function requiredOption(argv: string[], name: string): string {
  const index = argv.indexOf(name)
  const value = index >= 0 ? argv[index + 1] : undefined
  if (!value) throw new Error(`missing ${name}`)
  return value
}
