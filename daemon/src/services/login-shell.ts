import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'

export const SYSTEM_LOGIN_PATH = '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin'
export const BASH_LOGIN_EXEC_SCRIPT =
  'case "$1" in --stdout-stderr-fd3-fd4) shift; exec "$@" >&3 2>&4 ;; --stdout-fd3) shift; exec "$@" >&3 ;; --stdout-marker) marker=$2; shift 2; printf "%s" "$marker"; exec "$@" ;; --) shift; exec "$@" ;; *) exit 64 ;; esac'

interface BuildLoginSeedOptions {
  sourceEnv?: NodeJS.ProcessEnv
  platform?: NodeJS.Platform
}

export function buildLoginSeed(options: BuildLoginSeedOptions = {}): Record<string, string> {
  const source = options.sourceEnv ?? process.env
  const platform = options.platform ?? process.platform
  const seed: Record<string, string> = {
    HOME: required(source, 'HOME'),
    USER: required(source, 'USER'),
    LOGNAME: required(source, 'LOGNAME'),
    SHELL: source.SHELL || resolveLoginShellExecutable(platform, source),
    PATH: SYSTEM_LOGIN_PATH,
  }

  copyIfPresent(source, seed, 'LANG')
  copyIfPresent(source, seed, 'LANGUAGE')
  copyIfPresent(source, seed, 'BUN_FEATURE_FLAG_NO_ORPHANS')
  for (const key of Object.keys(source)
    .filter((key) => key.startsWith('LC_'))
    .sort()) {
    copyIfPresent(source, seed, key)
  }
  return seed
}

export interface LoginShellInvocation {
  executable: string
  args: string[]
  cwd: string
  env: NodeJS.ProcessEnv
}

export function buildLoginShellInvocation(options: {
  platform?: NodeJS.Platform
  cwd: string
  executable: string
  args?: string[]
  env: NodeJS.ProcessEnv
  stdoutFd3?: boolean
  stderrFd4?: boolean
  stdoutMarker?: string
}): LoginShellInvocation {
  const platform = options.platform ?? process.platform
  return {
    executable: resolveLoginShellExecutable(platform, options.env),
    args: [
      '-lic',
      BASH_LOGIN_EXEC_SCRIPT,
      'beecodeai-login',
      options.stderrFd4
        ? '--stdout-stderr-fd3-fd4'
        : options.stdoutFd3
          ? '--stdout-fd3'
          : options.stdoutMarker
            ? '--stdout-marker'
            : '--',
      ...(options.stdoutMarker ? [options.stdoutMarker] : []),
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
    executable: resolveLoginShellExecutable(process.platform, options.env ?? process.env),
    args: commandArgs,
    timeoutMs: options.timeoutMs,
    maxOutputBytes: options.maxOutputBytes,
    captureStdout: options.captureStdout,
    env: options.env,
    label: options.label,
  })
}

export function resolveLoginShellExecutable(
  platform: NodeJS.Platform,
  source: NodeJS.ProcessEnv,
): string {
  if (platform === 'darwin') return '/bin/zsh'
  if (platform === 'win32') return source.ComSpec || process.env.ComSpec || 'cmd.exe'
  return source.SHELL || '/bin/bash'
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
  const stdoutMarker = captureStdout && !captureStderr ? `beecodeai-${randomUUID()}\n` : undefined
  const invocation = buildLoginShellInvocation({
    cwd: options.cwd,
    executable: options.executable,
    args: options.args,
    env: options.env ?? buildLoginSeed(),
    stdoutFd3: captureStdout && captureStderr,
    stderrFd4: captureStderr,
    stdoutMarker,
  })

  return new Promise<Buffer | LoginShellCommandOutput>((resolve, reject) => {
    const child = spawn(invocation.executable, invocation.args, {
      cwd: invocation.cwd,
      env: invocation.env,
      stdio: captureStderr
        ? ['ignore', 'ignore', 'inherit', 'pipe', 'pipe']
        : captureStdout
          ? ['ignore', 'pipe', 'inherit']
          : ['ignore', 'ignore', 'inherit'],
    })
    const stdoutChunks: Buffer[] = []
    const stderrChunks: Buffer[] = []
    let stdoutBytes = 0
    let stderrBytes = 0
    let settled = false
    let outputError: LoginShellCommandError | undefined
    const stdout = captureStdout ? (captureStderr ? child.stdio[3] : child.stdout) : undefined
    const stdoutMarkerBuffer = stdoutMarker ? Buffer.from(stdoutMarker) : undefined
    let stdoutMarkerFound = stdoutMarkerBuffer === undefined
    let stdoutMarkerPending = Buffer.alloc(0)
    const stderr = captureStderr ? child.stdio[4] : undefined

    stdout?.on('data', (chunk: Buffer | string) => {
      let buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
      if (!stdoutMarkerFound && stdoutMarkerBuffer) {
        const candidate = Buffer.concat([stdoutMarkerPending, buffer])
        const markerIndex = candidate.indexOf(stdoutMarkerBuffer)
        if (markerIndex < 0) {
          stdoutMarkerPending = candidate.subarray(
            Math.max(0, candidate.length - stdoutMarkerBuffer.length + 1),
          )
          return
        }
        stdoutMarkerFound = true
        buffer = candidate.subarray(markerIndex + stdoutMarkerBuffer.length)
        stdoutMarkerPending = Buffer.alloc(0)
      }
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
      if (!stdoutMarkerFound) {
        finish(
          new LoginShellCommandError('nonzero_exit', `${options.label} output marker was missing`),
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
