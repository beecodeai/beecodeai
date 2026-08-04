import { execFile } from 'node:child_process'
import { promisify } from 'node:util'

const execFileAsync = promisify(execFile)
const FIXED_ENV = { LC_ALL: 'C', PATH: '/usr/sbin:/usr/bin:/sbin:/bin' }

type ExecuteOptions = {
  env: Record<string, string>
  timeout?: number
  killSignal?: NodeJS.Signals
}

type Execute = (
  file: string,
  args: string[],
  options: ExecuteOptions,
) => Promise<{ stdout: string; stderr: string }>

export interface SudoCommandOptions {
  timeoutMs?: number
}

function commandOptions(options?: SudoCommandOptions): ExecuteOptions {
  if (options?.timeoutMs === undefined) return { env: FIXED_ENV }
  return { env: FIXED_ENV, timeout: options.timeoutMs, killSignal: 'SIGKILL' }
}

const defaultExecute: Execute = async (file, args, options) => {
  const result = await execFileAsync(file, args, { ...options, encoding: 'utf8' })
  return { stdout: result.stdout, stderr: result.stderr }
}

export function createSudoRunner(execute: Execute = defaultExecute) {
  return (
    args: string[],
    options?: SudoCommandOptions,
  ): Promise<{ stdout: string; stderr: string }> =>
    execute('/usr/bin/sudo', args, commandOptions(options))
}

export function createSudoBtrfsRunner(execute: Execute = defaultExecute) {
  const sudo = createSudoRunner(execute)
  return (
    args: string[],
    options?: SudoCommandOptions,
  ): Promise<{ stdout: string; stderr: string }> => sudo(['-n', '/usr/bin/btrfs', ...args], options)
}

export const runSudo = createSudoRunner()
export const runSudoBtrfs = createSudoBtrfsRunner()
