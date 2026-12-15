import { spawn } from 'node:child_process'
import { parseWorkerGateArgs, runWorkerGate } from './worker-gate'

export function resolveWorkerOwnerPid(
  platform: NodeJS.Platform,
  env: NodeJS.ProcessEnv,
  processPid: number,
): number {
  const ownerPid =
    platform === 'win32' && env.BEECODEAI_WORKER_OWNER_PID
      ? Number(env.BEECODEAI_WORKER_OWNER_PID)
      : processPid
  if (!Number.isSafeInteger(ownerPid) || ownerPid <= 0) {
    throw new Error('BEECODEAI_WORKER_OWNER_PID must be a positive integer')
  }
  return ownerPid
}

export async function runWorkerGateEntry(argv: string[]): Promise<void> {
  const options = parseWorkerGateArgs(argv)
  const ownerPid = resolveWorkerOwnerPid(process.platform, process.env, process.pid)
  const result = await runWorkerGate({
    ...options,
    pid: ownerPid,
    env: process.env,
    fetchImpl: fetch,
    spawnWorker: spawn,
    execWorker: async (file, args, env) => {
      const execve = (
        process as typeof process & {
          execve?: (file: string, args: string[], env: NodeJS.ProcessEnv) => never
        }
      ).execve
      if (!execve) throw new Error('POSIX worker gate requires process.execve')
      execve(file, [file, ...args], env)
      throw new Error('process.execve returned unexpectedly')
    },
  })
  if (result.signal && process.platform !== 'win32') {
    process.kill(process.pid, result.signal)
    return
  }
  process.exitCode = result.exitCode ?? 1
}

// 供验证器直接 spawn 本文件（worker-gate 并发/清理验证）：CLI 路径从 internal 命令调用。
if (import.meta.main) {
  await runWorkerGateEntry(process.argv.slice(2))
}
