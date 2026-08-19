/**
 * Git 基准仓库缓存管理
 *
 * 维护一个本地基准仓库（cache），用于优化 Git clone 性能。
 * 并发安全：使用进程内 Mutex 按 repoId 互斥。
 */

import { existsSync } from 'node:fs'
import { mkdir, rm } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { CACHE_CLONE_TIMEOUT_MS, validateGitUrl } from './exec-utils'
import { readGitCommand, runGitCommand } from './git-command'
import { getRepoSourceCachePath, removeRepoWorkdirCache } from './workdir-cache'

// 进程内锁，按 repoId 互斥。export 用于测试验证锁清理。
export const locks = new Map<number, Promise<unknown>>()

/**
 * 按 repoId 维度的进程内互斥锁。
 * 同一 repo 的克隆/更新操作串行化，不同 repo 并行。
 */
export async function withRepoLock<T>(repoId: number, fn: () => Promise<T>): Promise<T> {
  const prev = locks.get(repoId) ?? Promise.resolve()
  let release!: () => void
  const gate = new Promise<void>((resolve) => {
    release = resolve
  })
  const chained = prev.then(() => gate)
  locks.set(repoId, chained)
  await prev
  try {
    return await fn()
  } finally {
    release()
    if (locks.get(repoId) === chained) {
      locks.delete(repoId)
    }
  }
}

async function gitClone(
  repoId: number,
  url: string,
  target: string,
  branch: string,
): Promise<void> {
  // 使用 -- 分隔选项和参数，防止 URL 被解析为命令行选项
  await runGitCommand(['clone', '--single-branch', '--branch', branch, '--', url, target], {
    cwd: dirname(target),
    repoId,
    timeoutMs: CACHE_CLONE_TIMEOUT_MS,
  })
}

async function gitFetchAndReset(repoId: number, repoPath: string, branch: string): Promise<void> {
  const headBeforeFetch = await readGitCommand(['rev-parse', '--verify', 'HEAD'], {
    cwd: repoPath,
    repoId,
    timeoutMs: CACHE_CLONE_TIMEOUT_MS,
  })
  await runGitCommand(['fetch', 'origin', branch], {
    cwd: repoPath,
    repoId,
    timeoutMs: CACHE_CLONE_TIMEOUT_MS,
  })
  const fetchedCommit = await readGitCommand(
    ['rev-parse', '--verify', `refs/remotes/origin/${branch}^{commit}`],
    { cwd: repoPath, repoId, timeoutMs: CACHE_CLONE_TIMEOUT_MS },
  )
  await runGitCommand(['reset', '--hard', fetchedCommit.trim()], {
    cwd: repoPath,
    repoId,
    timeoutMs: CACHE_CLONE_TIMEOUT_MS,
  })
  if (fetchedCommit.trim() !== headBeforeFetch.trim()) {
    await runGitCommand(['clean', '-fdx'], {
      cwd: repoPath,
      repoId,
      timeoutMs: CACHE_CLONE_TIMEOUT_MS,
    })
  }
}

async function getCurrentRemoteUrl(repoId: number, repoPath: string): Promise<string | null> {
  try {
    const stdout = await readGitCommand(['remote', 'get-url', 'origin'], {
      cwd: repoPath,
      repoId,
      timeoutMs: CACHE_CLONE_TIMEOUT_MS,
    })
    return stdout.trim()
  } catch {
    return null
  }
}

async function getCurrentBranch(repoId: number, repoPath: string): Promise<string> {
  const stdout = await readGitCommand(['symbolic-ref', '--short', 'HEAD'], {
    cwd: repoPath,
    repoId,
    timeoutMs: CACHE_CLONE_TIMEOUT_MS,
  })
  return stdout.trim()
}

async function rebuildCache(
  repoId: number,
  cachePath: string,
  gitUrl: string,
  branch: string,
): Promise<void> {
  await rm(cachePath, { recursive: true, force: true })
  await removeRepoWorkdirCache(repoId)
  await gitClone(repoId, gitUrl, cachePath, branch)
}

/**
 * 确保基准仓库存在且最新。
 *
 * 方案 A：fetch 失败时保留旧 cache + 返回 warning。
 *
 * @returns cache 目录路径，以及可能的 warning 信息
 * @throws 首次克隆失败或主分支变更重建失败时抛异常
 */
export async function ensureRepoCached(
  repoId: number,
  gitUrl: string,
  branch: string,
): Promise<{ cachePath: string; warning?: string }> {
  // Layer 3: 深度防御，校验 gitUrl 安全性
  const urlError = validateGitUrl(gitUrl)
  if (urlError) {
    throw new Error(urlError)
  }

  const cachePath = getRepoSourceCachePath(repoId)

  if (!existsSync(cachePath)) {
    await mkdir(join(cachePath, '..'), { recursive: true })
    await gitClone(repoId, gitUrl, cachePath, branch)
    return { cachePath }
  }

  // 检测 remote URL 是否变更
  const currentRemoteUrl = await getCurrentRemoteUrl(repoId, cachePath)
  if (currentRemoteUrl && currentRemoteUrl !== gitUrl) {
    console.log(
      `[git-cache] Remote URL changed (${currentRemoteUrl} → ${gitUrl}), rebuilding cache ${cachePath}`,
    )
    await rebuildCache(repoId, cachePath, gitUrl, branch)
    return { cachePath }
  }

  // 检测主分支是否变更
  let currentBranch: string
  try {
    currentBranch = await getCurrentBranch(repoId, cachePath)
  } catch (err) {
    // detached HEAD 或其他异常，记录原因后重建
    console.error(
      `[git-cache] Failed to read branch of cache ${cachePath}:`,
      err instanceof Error ? err.message : String(err),
    )
    await rebuildCache(repoId, cachePath, gitUrl, branch)
    return { cachePath }
  }

  if (currentBranch !== branch) {
    console.log(
      `[git-cache] Branch changed (${currentBranch} → ${branch}), rebuilding cache ${cachePath}`,
    )
    await rebuildCache(repoId, cachePath, gitUrl, branch)
    return { cachePath }
  }

  // 更新 cache
  try {
    await gitFetchAndReset(repoId, cachePath, branch)
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error)
    console.error(`[git-cache] Cache update failed for ${cachePath}: ${msg}`)
    return { cachePath, warning: `Cache update failed, using stale cache: ${msg}` }
  }

  return { cachePath }
}
