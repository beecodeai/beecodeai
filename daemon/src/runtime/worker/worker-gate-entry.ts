import { spawn } from 'node:child_process'
import { parseWorkerGateArgs, runWorkerGate } from './worker-gate'

export async function runWorkerGateEntry(argv: string[]): Promise<void> {
  const options = parseWorkerGateArgs(argv)
  const result = await runWorkerGate({
    ...options,
    pid: process.pid,
    env: process.env,
    fetchImpl: fetch,
    spawnWorker: spawn,
    execWorker: async (file, args, env) => {
      const execve = (
        process as typeof process & {
          execve?: (file: string, args: string[], options: { env: NodeJS.ProcessEnv }) => never
        }
      ).execve
      if (!execve) throw new Error('POSIX worker gate requires process.execve')
      execve(file, args, { env })
      throw new Error('process.execve returned unexpectedly')
    },
  })
  if (result.signal && process.platform !== 'win32') {
    process.kill(process.pid, result.signal)
    return
  }
  process.exitCode = result.exitCode ?? 1
}
