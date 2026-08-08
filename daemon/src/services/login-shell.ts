import { spawn } from 'node:child_process'

export const SYSTEM_LOGIN_PATH = '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin'
export const BASH_LOGIN_EXEC_SCRIPT =
  'case "$1" in --stdout-stderr-fd3-fd4) shift; exec "$@" >&3 2>&4 ;; --stdout-fd3) shift; exec "$@" >&3 ;; --) shift; exec "$@" ;; *) exit 64 ;; esac'

interface BuildLoginSeedOptions {
  sourceEnv?: NodeJS.ProcessEnv
  port?: string
}

export function buildLoginSeed(options: BuildLoginSeedOptions = {}): Record<string, string> {
  const source = options.sourceEnv ?? process.env
  const seed: Record<string, string> = {
    HOME: required(source, 'HOME'),
    USER: required(source, 'USER'),
    LOGNAME: required(source, 'LOGNAME'),
    SHELL: '/bin/bash',
    PATH: SYSTEM_LOGIN_PATH,
  }

  copyIfPresent(source, seed, 'LANG')
  copyIfPresent(source, seed, 'LANGUAGE')
  for (const key of Object.keys(source)
    .filter((key) => key.startsWith('LC_'))
    .sort()) {
    copyIfPresent(source, seed, key)
  }
  copyIfPresent(source, seed, 'BEECODEAI_ENV')
  copyIfPresent(source, seed, 'BEECODEAI_DIR')
  if (options.port) seed.BEECODEAI_PORT = options.port
  return seed
}

export interface LoginShellInvocation {
  executable: '/bin/bash'
  args: string[]
  cwd: string
  env: NodeJS.ProcessEnv
}

export function buildLoginShellInvocation(options: {
  cwd: string
  executable: string
  args?: string[]
  env: NodeJS.ProcessEnv
  stdoutFd3?: boolean
  stderrFd4?: boolean
}): LoginShellInvocation {
  return {
    executable: '/bin/bash',
    args: [
      '-lic',
      BASH_LOGIN_EXEC_SCRIPT,
      'beecodeai-login',
      options.stderrFd4 ? '--stdout-stderr-fd3-fd4' : options.stdoutFd3 ? '--stdout-fd3' : '--',
      options.executable,
      ...(options.args ?? []),
    ],
    cwd: options.cwd,
    env: options.env,
  }
}

export async function runLoginShellCommand(options: {
  cwd: string
  command: string
  timeoutMs: number
  maxOutputBytes?: number
  captureStdout?: boolean
  env?: NodeJS.ProcessEnv
  label: string
}): Promise<Buffer> {
  const commandArgs = ['-euo', 'pipefail', '-c', options.command, options.label]
  return runLoginShellProcess({
    cwd: options.cwd,
    executable: '/bin/bash',
    args: commandArgs,
    timeoutMs: options.timeoutMs,
    maxOutputBytes: options.maxOutputBytes,
    captureStdout: options.captureStdout,
    env: options.env,
    label: options.label,
  })
}

export interface LoginShellCommandOutput {
  stdout: Buffer
  stderr: Buffer
}

export type LoginShellCommandFailureKind = 'spawn' | 'timeout' | 'output_overflow' | 'nonzero_exit'

export class LoginShellCommandError extends Error {
  constructor(
    public readonly kind: LoginShellCommandFailureKind,
    message: string,
    public readonly details: {
      exitCode?: number | null
      signal?: NodeJS.Signals | null
      stream?: 'stdout' | 'stderr'
      maxBytes?: number
      stderr?: Buffer
    } = {},
  ) {
    super(message)
    this.name = 'LoginShellCommandError'
  }

  get exitCode(): number | null | undefined {
    return this.details.exitCode
  }

  get signal(): NodeJS.Signals | null | undefined {
    return this.details.signal
  }

  get stream(): 'stdout' | 'stderr' | undefined {
    return this.details.stream
  }

  get maxBytes(): number | undefined {
    return this.details.maxBytes
  }

  get stderr(): Buffer | undefined {
    return this.details.stderr
  }
}

interface LoginShellProcessOptions {
  cwd: string
  executable: string
  args?: string[]
  timeoutMs: number
  maxOutputBytes?: number
  maxStderrBytes?: number
  captureStdout?: boolean
  captureStderr?: boolean
  env?: NodeJS.ProcessEnv
  label: string
}

export function runLoginShellProcess(
  options: LoginShellProcessOptions & { captureStderr: true },
): Promise<LoginShellCommandOutput>
export function runLoginShellProcess(options: LoginShellProcessOptions): Promise<Buffer>
export function runLoginShellProcess(
  options: LoginShellProcessOptions,
): Promise<Buffer | LoginShellCommandOutput> {
  const captureStdout = options.captureStdout ?? false
  const captureStderr = options.captureStderr ?? false
  const invocation = buildLoginShellInvocation({
    cwd: options.cwd,
    executable: options.executable,
    args: options.args,
    env: options.env ?? buildLoginSeed(),
    stdoutFd3: captureStdout,
    stderrFd4: captureStderr,
  })

  return new Promise<Buffer | LoginShellCommandOutput>((resolve, reject) => {
    const child = spawn(invocation.executable, invocation.args, {
      cwd: invocation.cwd,
      env: invocation.env,
      stdio: captureStderr
        ? ['ignore', 'ignore', 'inherit', 'pipe', 'pipe']
        : captureStdout
          ? ['ignore', 'inherit', 'inherit', 'pipe']
          : ['ignore', 'ignore', 'inherit'],
    })
    const stdoutChunks: Buffer[] = []
    const stderrChunks: Buffer[] = []
    let stdoutBytes = 0
    let stderrBytes = 0
    let settled = false
    let outputError: LoginShellCommandError | undefined
    const stdout = captureStdout ? child.stdio[3] : undefined
    const stderr = captureStderr ? child.stdio[4] : undefined

    stdout?.on('data', (chunk: Buffer | string) => {
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
      stdoutBytes += buffer.length
      if (stdoutBytes > (options.maxOutputBytes ?? Number.POSITIVE_INFINITY)) {
        outputError = new LoginShellCommandError(
          'output_overflow',
          `${options.label} stdout exceeded ${options.maxOutputBytes} bytes`,
          { stream: 'stdout', maxBytes: options.maxOutputBytes },
        )
        child.kill('SIGKILL')
        return
      }
      stdoutChunks.push(buffer)
    })
    stderr?.on('data', (chunk: Buffer | string) => {
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
      stderrBytes += buffer.length
      if (stderrBytes > (options.maxStderrBytes ?? Number.POSITIVE_INFINITY)) {
        outputError = new LoginShellCommandError(
          'output_overflow',
          `${options.label} stderr exceeded ${options.maxStderrBytes} bytes`,
          { stream: 'stderr', maxBytes: options.maxStderrBytes },
        )
        child.kill('SIGKILL')
        return
      }
      stderrChunks.push(buffer)
    })
    const timer = setTimeout(() => {
      outputError = new LoginShellCommandError(
        'timeout',
        `${options.label} timed out after ${options.timeoutMs}ms`,
      )
      child.kill('SIGKILL')
    }, options.timeoutMs)

    child.once('error', (error) => {
      finish(
        new LoginShellCommandError('spawn', `${options.label} failed to start: ${error.message}`),
      )
    })
    child.once('close', (code, signal) => {
      if (outputError) {
        finish(
          new LoginShellCommandError(outputError.kind, outputError.message, {
            ...outputError.details,
            stderr: Buffer.concat(stderrChunks),
          }),
        )
        return
      }
      if (code !== 0) {
        finish(
          new LoginShellCommandError(
            'nonzero_exit',
            `${options.label} failed with ${signal ? `signal ${signal}` : `exit code ${code}`}`,
            { exitCode: code, signal, stderr: Buffer.concat(stderrChunks) },
          ),
        )
        return
      }
      const result = Buffer.concat(stdoutChunks)
      finish(
        undefined,
        captureStderr ? { stdout: result, stderr: Buffer.concat(stderrChunks) } : result,
      )
    })

    function finish(
      error?: Error,
      result: Buffer | LoginShellCommandOutput = Buffer.alloc(0),
    ): void {
      if (settled) return
      settled = true
      clearTimeout(timer)
      if (error) reject(error)
      else resolve(result)
    }
  })
}

function required(source: NodeJS.ProcessEnv, key: string): string {
  const value = source[key]
  if (!value) throw new Error(`login environment requires ${key}`)
  return value
}

function copyIfPresent(
  source: NodeJS.ProcessEnv,
  target: Record<string, string>,
  key: string,
): void {
  const value = source[key]
  if (value !== undefined) target[key] = value
}
