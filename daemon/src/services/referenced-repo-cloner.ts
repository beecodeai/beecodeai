/**
 * 引用代码库克隆服务
 *
 * 负责把任务评论中 @ 引用的代码库克隆到任务级目录，供 Agent 只读查看。
 *
 * 目录结构：tasks/{taskId}/referenced-repos/{repoId}/
 * TTL 清理器统一负责清理（整个 tasks/{taskId} 一起删）。
 *
 * 克隆策略复用现有三级降级（CoW → 引用 → 完整）+ git cache。
 * local_path 类型不需要 clone，直接返回本地路径。
 */

import { existsSync } from 'node:fs'
import type { DrizzleDb } from '../db/database'
import { getRepo, type RepoRow } from '../db/repos'
import { getDiskCapacityService } from '../resources/disk-capacity'
import { taskReferencedRepoDir } from './task-paths'
import { ensureTaskSubvolume } from './task-subvolume'
import { cloneRepo } from './workdir'

/**
 * 单个引用代码库的克隆结果。
 * 成功时 path 为绝对路径，error 为 null。
 * 失败时 path 可能为目录路径（如 local_path 已解析），error 为错误信息。
 */
export interface ReferencedRepoResult {
  repoId: string
  /** 代码库本地路径（Agent 可读的绝对路径） */
  path: string | null
  /** 错误信息，成功时为 null */
  error: string | null
  /** Repo 配置（用于上下文注入） */
  repo: RepoRow | null
}

/**
 * 确保单个引用代码库已就绪。
 *
 * 处理逻辑：
 * 1. 查询 repos 表，不存在 → 返回 null
 * 2. 自引用（与任务所属 repo 相同）→ 跳过，不 clone
 * 3. git 类型：异步 clone 到任务目录，失败返回 error
 * 4. local_path 类型：直接返回本地路径，不 clone
 *
 * @param db - 数据库实例
 * @param taskId - 当前任务 ID
 * @param repoId - 引用的代码库 ID
 * @param taskRepoId - 任务所属 repo ID（用于跳过自引用）
 * @returns 结果，repo 不存在或自引用时返回 null
 */
export async function ensureReferencedRepo(
  db: DrizzleDb,
  taskId: string,
  repoId: string,
  taskRepoId: string,
): Promise<ReferencedRepoResult | null> {
  // 查询 repos 表
  const repo = getRepo(db, repoId)
  if (!repo) {
    console.log(`[referenced-repo] Repo "${repoId}" not found, skipping`)
    return null
  }

  // 自引用跳过
  if (repoId === taskRepoId) {
    console.log(
      `[referenced-repo] Repo "${repoId}" is the task's own repo, skipping self-reference`,
    )
    return null
  }

  // local_path 类型：不需要 clone，直接返回本地路径
  if (repo.repo_type === 'local_path' && repo.local_path) {
    const { expandTilde } = await import('./workdir')
    const expanded = expandTilde(repo.local_path)
    if (!existsSync(expanded)) {
      return {
        repoId,
        path: expanded,
        error: `引用代码库 "${repoId}" 的本地路径不存在: ${expanded}`,
        repo,
      }
    }
    return { repoId, path: expanded, error: null, repo }
  }

  // git 类型：clone 到任务目录
  if (!repo.git_url) {
    return {
      repoId,
      path: null,
      error: `引用代码库 "${repoId}" 未配置 git_url，无法克隆`,
      repo,
    }
  }

  await getDiskCapacityService().assertCanCreate()
  await ensureTaskSubvolume(taskId)
  const targetDir = taskReferencedRepoDir(taskId, repoId)

  // 如果已存在，跳过 clone（后续可扩展为 fetch 更新）
  if (existsSync(targetDir)) {
    console.log(`[referenced-repo] Repo "${repoId}" already cloned at ${targetDir}`)
    return { repoId, path: targetDir, error: null, repo }
  }

  // 确保父目录存在
  const { dirname } = await import('node:path')
  const { mkdir: mkdirAsync } = await import('node:fs/promises')
  await mkdirAsync(dirname(targetDir), { recursive: true })

  // 执行 clone
  const cloneRepoForRef = {
    id: repo.id,
    git_url: repo.git_url,
    branch: repo.branch,
    allow_init_script: repo.allow_init_script,
    workdir_cache_json: repo.workdir_cache_json,
  }
  const error = await cloneRepo(targetDir, cloneRepoForRef)
  if (error) {
    console.error(`[referenced-repo] Failed to clone "${repoId}": ${error}`)
    return { repoId, path: targetDir, error, repo }
  }

  console.log(`[referenced-repo] Cloned "${repoId}" to ${targetDir}`)
  return { repoId, path: targetDir, error: null, repo }
}

/**
 * 确保多个引用代码库已就绪。
 *
 * 并发执行各 repo 的克隆，不阻塞。返回所有结果。
 * 跳过自引用和不存在的 repo（null 结果）。
 *
 * @returns 非 null 的结果数组（每个元素对应一个有效的引用）
 */
export async function ensureReferencedRepos(
  db: DrizzleDb,
  taskId: string,
  repoIds: string[],
  taskRepoId: string,
): Promise<ReferencedRepoResult[]> {
  const results = await Promise.all(
    repoIds.map((repoId) => ensureReferencedRepo(db, taskId, repoId, taskRepoId)),
  )
  return results.filter((r): r is ReferencedRepoResult => r !== null)
}
