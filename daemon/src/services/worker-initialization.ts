import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { resolveLoginShellExecutable } from './login-shell'

const execFileAsync = promisify(execFile)
export const WORKER_INITIALIZATION_TIMEOUT_MS = 120_000

export interface WorkerInitialization {
  cloneRoot: string
  allowInitScript: boolean
  dbCommand?: string
}

/** Runs first-start repository initialization inside the finalized Worker environment. */
export async function runWorkerInitialization(
  initialization: WorkerInitialization,
): Promise<string | null> {
  if (!initialization.allowInitScript) return null

  const initFile = join(initialization.cloneRoot, '.beecodeai', 'init.sh')
  const command = initialization.dbCommand
  if (command === undefined && !existsSync(initFile)) return null

  try {
    await execFileAsync(
      resolveLoginShellExecutable(process.platform, process.env),
      command === undefined
        ? [initFile]
        : ['-euo', 'pipefail', '-c', command, 'beecodeai-repository-init'],
      {
        cwd: initialization.cloneRoot,
        env: process.env,
        timeout: WORKER_INITIALIZATION_TIMEOUT_MS,
      },
    )
    return null
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    console.error(`[worker-init] initialization failed in ${initialization.cloneRoot}: ${message}`)
    return `初始化脚本执行失败（Worker 已继续启动）：${message}`
  }
}
