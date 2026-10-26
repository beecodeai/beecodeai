import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { isGitLike } from '../utils/repo-type'
import { resolveLoginShellExecutable } from './login-shell'

const execFileAsync = promisify(execFile)
export const WORKER_INITIALIZATION_TIMEOUT_MS = 120_000

export interface WorkerInitialization {
  cloneRoot: string
  allowInitScript: boolean
  dbCommand?: string
}

/** 由 Repo 配置构造 Worker 初始化参数；非 git 或未开启 Repo setup 时返回 undefined。 */
export function buildWorkerInitialization(
  repo: { repoType: string; allowInitScript: boolean; initSh: string | null } | null,
  cloneRoot: string,
): WorkerInitialization | undefined {
  if (repo === null || !isGitLike(repo.repoType) || !repo.allowInitScript) return undefined
  return {
    cloneRoot,
    allowInitScript: true,
    ...(repo.initSh ? { dbCommand: repo.initSh } : {}),
  }
}

/** Runs repository initialization on every Worker start inside the finalized Worker environment. */
export async function runWorkerInitialization(
  initialization: WorkerInitialization,
): Promise<string | null> {
  if (process.platform === 'win32') return null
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
