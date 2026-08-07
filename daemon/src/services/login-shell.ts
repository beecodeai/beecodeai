import { spawn } from 'node:child_process'

export const SYSTEM_LOGIN_PATH = '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin'
export const BASH_LOGIN_EXEC_SCRIPT =
  'case "$1" in --stdout-fd3) shift; exec "$@" >&3 ;; --) shift; exec "$@" ;; *) exit 64 ;; esac'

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
}): LoginShellInvocation {
  return {
    executable: '/bin/bash',
    args: [
      '-lic',
      BASH_LOGIN_EXEC_SCRIPT,
      'beecodeai-login',
      options.stdoutFd3 ? '--stdout-fd3' : '--',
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

export async function runLoginShellProcess(options: {
  cwd: string
  executable: string
  args?: string[]
  timeoutMs: number
  maxOutputBytes?: number
  captureStdout?: boolean
  env?: NodeJS.ProcessEnv
  label: string
}): Promise<Buffer> {
  const captureStdout = options.captureStdout ?? false
  const invocation = buildLoginShellInvocation({
    cwd: options.cwd,
    executable: options.executable,
    args: options.args,
    env: options.env ?? buildLoginSeed(),
    stdoutFd3: captureStdout,
  })

  return new Promise<Buffer>((resolve, reject) => {
    const child = spawn(invocation.executable, invocation.args, {
      cwd: invocation.cwd,
      env: invocation.env,
      stdio: captureStdout
        ? ['ignore', 'inherit', 'inherit', 'pipe']
        : ['ignore', 'ignore', 'inherit'],
    })
    const chunks: Buffer[] = []
    let outputBytes = 0
    let settled = false
    let outputError: Error | undefined
    const output = captureStdout ? child.stdio[3] : undefined
    output?.on('data', (chunk: Buffer | string) => {
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
      outputBytes += buffer.length
      if (outputBytes > (options.maxOutputBytes ?? Number.POSITIVE_INFINITY)) {
        outputError = new Error(`${options.label} stdout exceeded ${options.maxOutputBytes} bytes`)
        child.kill('SIGKILL')
        return
      }
      chunks.push(buffer)
    })
    const timer = setTimeout(() => {
      outputError = new Error(`${options.label} timed out after ${options.timeoutMs}ms`)
      child.kill('SIGKILL')
    }, options.timeoutMs)

    child.once('error', (error) => finish(error))
    child.once('close', (code, signal) => {
      if (outputError) {
        finish(outputError)
        return
      }
      if (code !== 0) {
        finish(
          new Error(
            `${options.label} failed with ${signal ? `signal ${signal}` : `exit code ${code}`}`,
          ),
        )
        return
      }
      finish(undefined, Buffer.concat(chunks))
    })

    function finish(error?: Error, result = Buffer.alloc(0)): void {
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
