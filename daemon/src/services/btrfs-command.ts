import { execFile } from 'node:child_process'
import { promisify } from 'node:util'

const execFileAsync = promisify(execFile)
const FIXED_ENV = { LC_ALL: 'C', PATH: '/usr/sbin:/usr/bin:/sbin:/bin' }

export const BTRFS_EXECUTABLE = '/usr/bin/btrfs'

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

export interface BtrfsCommandOptions {
  timeoutMs?: number
}

function commandOptions(options?: BtrfsCommandOptions): ExecuteOptions {
  if (options?.timeoutMs === undefined) return { env: FIXED_ENV }
  return { env: FIXED_ENV, timeout: options.timeoutMs, killSignal: 'SIGKILL' }
}

const defaultExecute: Execute = async (file, args, options) => {
  const result = await execFileAsync(file, args, { ...options, encoding: 'utf8' })
  return { stdout: result.stdout, stderr: result.stderr }
}

export function createBtrfsRunner(execute: Execute = defaultExecute) {
  return (
    args: string[],
    options?: BtrfsCommandOptions,
  ): Promise<{ stdout: string; stderr: string }> =>
    execute(BTRFS_EXECUTABLE, args, commandOptions(options))
}

export const runBtrfs = createBtrfsRunner()
