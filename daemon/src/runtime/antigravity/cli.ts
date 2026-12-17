import { spawn } from 'node:child_process'
import { getBeecodeaiDir } from '../../env-config'
import { getLoginEnvironment } from '../../services/login-shell'
import {
  buildExternalProductSpawnInvocation,
  resolveExternalProductPath,
} from '../external-product'
import { ANTIGRAVITY_EXECUTABLE, antigravityBaseEnv } from './config'

const MAX_CAPTURE_BYTES = 64 * 1024

export interface AntigravityCliContext {
  env: Record<string, string>
  executable: string
}

export async function resolveAntigravityCliContext(): Promise<AntigravityCliContext | undefined> {
  const env = antigravityBaseEnv(await getLoginEnvironment(getBeecodeaiDir()))
  const executable = await resolveExternalProductPath(ANTIGRAVITY_EXECUTABLE, {
    cwd: getBeecodeaiDir(),
    resolvedEnv: env,
  })
  if (!executable) return undefined
  return { env, executable }
}

export interface AntigravityCommandResult {
  exitCode: number | null
  signal: NodeJS.Signals | null
  stdout: string
  stderr: string
  timedOut: boolean
}

/** 短命令（login --status / logout）的只读执行器；有界超时并回收进程。 */
export function runAntigravityCommand(
  executable: string,
  args: readonly string[],
  env: Record<string, string>,
  timeoutMs: number,
): Promise<AntigravityCommandResult> {
  const invocation = buildExternalProductSpawnInvocation(process.platform, executable, args, env)
  return new Promise((resolve, reject) => {
    const proc = spawn(invocation.executable, invocation.args, {
      env,
      cwd: getBeecodeaiDir(),
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    let stdout = ''
    let stderr = ''
    let timedOut = false
    const append = (current: string, chunk: Buffer): string => {
      const next = current + chunk.toString('utf8')
      return next.length > MAX_CAPTURE_BYTES ? next.slice(next.length - MAX_CAPTURE_BYTES) : next
    }
    proc.stdout.on('data', (chunk: Buffer) => {
      stdout = append(stdout, chunk)
    })
    proc.stderr.on('data', (chunk: Buffer) => {
      stderr = append(stderr, chunk)
    })
    const timer = setTimeout(() => {
      timedOut = true
      proc.kill('SIGTERM')
      setTimeout(() => {
        if (proc.exitCode === null && proc.signalCode === null) proc.kill('SIGKILL')
      }, 1_000).unref()
    }, timeoutMs)
    proc.once('error', (error) => {
      clearTimeout(timer)
      reject(error)
    })
    proc.once('exit', (exitCode, signal) => {
      clearTimeout(timer)
      resolve({ exitCode, signal, stdout, stderr, timedOut })
    })
  })
}
