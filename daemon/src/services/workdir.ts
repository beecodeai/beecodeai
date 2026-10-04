/**
 * 工作目录准备
 *
 * 提供固定 Task/Agent 工作目录创建和 Git clone 功能。
 * clone 使用优化的三级降级策略（CoW → 引用 → 完整）。
 */

import { existsSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { getDiskCapacityService } from '../resources/disk-capacity'
import { cloneRepoOptimized } from './clone-strategy'
import { CACHE_CLONE_TIMEOUT_MS } from './exec-utils'
import { readGitCommand } from './git-command'
import { taskWorkdir } from './task-paths'
import { ensureTaskSubvolume } from './task-subvolume'

/** 创建并返回由 Task ID 和 Agent ID 唯一确定的工作目录。 */
export async function prepareWorkdir(agentId: number, taskId: number): Promise<string> {
  await getDiskCapacityService().assertCanCreate()
  await ensureTaskSubvolume(taskId)
  const abs = taskWorkdir(taskId, agentId)
  mkdirSync(abs, { recursive: true })
  return abs
}

async function getWorkdirRemoteUrl(workdir: string): Promise<string | null> {
  try {
    const stdout = await readGitCommand(['remote', 'get-url', 'origin'], {
      cwd: workdir,
      timeoutMs: CACHE_CLONE_TIMEOUT_MS,
    })
    return stdout.trim()
  } catch {
    return null
  }
}

/** 克隆 Git 代码库到固定工作目录；已有同源 clone 时直接复用。 */
export async function cloneRepo(
  workdir: string,
  repo: {
    id: number
    gitUrl: string | null
    branch: string
    allowInitScript?: boolean
    workdirCacheJson?: string | null
  },
): Promise<string | null> {
  if (!repo.gitUrl) return null

  const gitDir = join(workdir, '.git')
  if (existsSync(gitDir)) {
    const currentRemoteUrl = await getWorkdirRemoteUrl(workdir)
    if (currentRemoteUrl === null) return 'Existing Git workdir is unreadable'
    if (currentRemoteUrl === repo.gitUrl) return null
    console.log(`[workdir] Repo ${repo.id} remote changed; preparing replacement`)
  }

  try {
    const warning = await cloneRepoOptimized(
      workdir,
      repo.id,
      repo.gitUrl,
      repo.branch,
      repo.allowInitScript ?? false,
      repo.workdirCacheJson,
    )
    if (warning)
      console.warn(
        `[workdir] Repo ${repo.id} cache unavailable; using source-only workdir: ${warning}`,
      )
    return null
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Clone failed'
    console.error(`[workdir] Repo ${repo.id} clone failed: ${message}`)
    return message
  }
}

/** 准备固定工作目录中的 Git clone/cache。 */
export async function prepareWorkdirForAgent(
  workdir: string,
  repo: {
    id: number
    gitUrl: string | null
    branch: string
    allowInitScript?: boolean
    workdirCacheJson?: string | null
  },
): Promise<string[]> {
  const cloneError = await cloneRepo(workdir, repo)
  return cloneError ? [cloneError] : []
}
