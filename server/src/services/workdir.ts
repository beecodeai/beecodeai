/**
 * 工作目录准备
 *
 * 提供工作目录创建和 Git clone 等功能。
 * clone 使用优化的三级降级策略（CoW → 引用 → 完整）。
 * 支持两种 Repo 类型：git（Git 仓库克隆）和 local_path（固定本地路径）。
 */

import { existsSync, mkdirSync, realpathSync, statSync } from 'node:fs'
import { rm } from 'node:fs/promises'
import { homedir } from 'node:os'
import { isAbsolute, join, normalize, relative, sep } from 'node:path'
import { getDiskCapacityService } from '../resources/disk-capacity'
import { cloneRepoOptimized } from './clone-strategy'
import { CACHE_CLONE_TIMEOUT_MS } from './exec-utils'
import { readGitCommand } from './git-command'
import { taskWorkdir } from './task-paths'
import { ensureTaskSubvolume } from './task-subvolume'

/**
 * 展开路径中的 ~ 符号为用户 home 目录。
 *
 * 仅处理以 ~ 或 ~/ 开头的路径。~user 格式不支持。
 * 不修改其他路径（保持原始值返回，包括普通相对路径）。
 *
 * @param rawPath - 原始路径，可能包含 ~
 * @returns 展开后的绝对路径，或原始路径（如果不以 ~ 开头）
 */
export function expandTilde(rawPath: string): string {
  if (rawPath === '~') return homedir()
  if (rawPath.startsWith(`~${sep}`)) return join(homedir(), rawPath.slice(2))
  return rawPath
}

/**
 * 准备工作目录（同步创建目录）。
 *
 * 只负责创建目录，不执行 clone 或 init.sh。
 * 返回工作目录的绝对路径 `tasks/{taskId}/workdirs/{agentId}`（路径由 task-paths 统一构造）。
 */
export async function prepareWorkdir(agentId: string, taskId: string): Promise<string> {
  await getDiskCapacityService().assertCanCreate()
  await ensureTaskSubvolume(taskId)
  const abs = taskWorkdir(taskId, agentId)
  mkdirSync(abs, { recursive: true })
  return abs
}

/**
 * 获取工作目录的 origin remote URL。
 * 读取失败时返回 null（如 .git 损坏或没有 origin）。
 */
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

/**
 * 克隆代码库到工作目录。
 *
 * 使用优化的克隆策略（CoW → 引用克隆 → 完整克隆），自动降级。
 * 当工作目录已存在但 remote URL 不匹配时，删除旧目录重新克隆。
 * 失败时返回错误信息字符串，不抛出异常。
 *
 * @returns 成功返回 null，失败返回错误信息（包括 cache 更新失败的 warning）
 */
export async function cloneRepo(
  workdir: string,
  repo: {
    id: string
    git_url: string | null
    branch: string
    allow_init_script?: boolean
    workdir_cache_json?: string | null
  },
): Promise<string | null> {
  if (!repo.git_url) return null

  const gitDir = join(workdir, '.git')

  // 检测 remote URL 是否变更
  if (existsSync(gitDir)) {
    const currentRemoteUrl = await getWorkdirRemoteUrl(workdir)
    if (currentRemoteUrl !== null && currentRemoteUrl !== repo.git_url) {
      console.log(
        `[workdir] Remote URL changed (${currentRemoteUrl} → ${repo.git_url}), re-cloning to ${workdir}`,
      )
      try {
        await rm(workdir, { recursive: true, force: true })
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        console.error(`[workdir] Failed to remove old workdir ${workdir}:`, message)
        return message
      }
      // 继续执行克隆逻辑
    } else {
      return null
    }
  }

  try {
    const warning = await cloneRepoOptimized(
      workdir,
      repo.id,
      repo.git_url,
      repo.branch,
      repo.allow_init_script ?? false,
      repo.workdir_cache_json,
    )
    if (warning) {
      console.warn(`[workdir] Clone warning for ${repo.git_url}: ${warning}`)
      return warning
    }
    return null
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    console.error(`[workdir] Failed to clone ${repo.git_url} to ${workdir}:`, message)
    return message
  }
}

/**
 * 准备工作目录（clone/cache hydrate）。
 *
 * 独立函数，便于测试。
 * @returns 错误信息数组（可能为空）
 */
export async function prepareWorkdirForAgent(
  workdir: string,
  repo: {
    id: string
    git_url: string | null
    branch: string
    allow_init_script?: boolean
    workdir_cache_json?: string | null
  },
): Promise<string[]> {
  const errors: string[] = []

  const cloneError = await cloneRepo(workdir, repo)
  if (cloneError) errors.push(cloneError)
  return errors
}

/**
 * 解析 Agent 的实际工作目录。
 *
 * 从 clone 根目录和子目录配置计算出 Agent 应该使用的 cwd。
 * 纯函数，不执行任何 I/O（存在性检查由调用方在 clone 后做）。
 *
 * 安全校验：
 * - null/空字符串 → 返回 cloneRoot（仓库根）
 * - 拒绝绝对路径（防止逃逸）
 * - 拒绝包含 `..` 段的路径（防止目录穿越）
 * - 解析后校验结果仍在 cloneRoot 内
 *
 * @param cloneRoot - clone 的根目录（如 ~/.beecodeai-v4/tasks/{taskId}/workdirs/{agentId}）
 * @param subdirectory - Repo 配置的子目录（相对路径，可空）
 * @returns Agent 的实际工作目录绝对路径
 * @throws {Error} 子目录不安全时抛出
 */
export function resolveSubdir(cloneRoot: string, subdirectory: string | null): string {
  if (!subdirectory || subdirectory.trim() === '') {
    return cloneRoot
  }

  // 拒绝绝对路径（在 strip 之前判断，防止 /etc/passwd 被 strip 成相对路径绕过）
  const trimmed = subdirectory.trim()
  if (isAbsolute(trimmed)) {
    throw new Error(`子目录不能是绝对路径: ${trimmed}`)
  }

  // 去除首尾斜杠（用户可能输入 "/daemon/"）
  const cleaned = trimmed.replace(/^\/+/, '').replace(/\/+$/, '')

  if (cleaned === '') {
    return cloneRoot
  }

  // 拒绝包含 .. 的段（防目录穿越）
  if (cleaned.split('/').some((seg) => seg === '..' || seg === '.')) {
    throw new Error(`子目录不能包含 ".." 或 "." 段: ${cleaned}`)
  }

  const normalized = normalize(join(cloneRoot, cleaned))

  // 双重校验：解析后仍在 cloneRoot 内
  if (!normalized.startsWith(`${cloneRoot}/`) && normalized !== cloneRoot) {
    throw new Error(`子目录超出仓库范围: ${cleaned}`)
  }

  return normalized
}

/**
 * Resolve a configured repo subdirectory after clone/cache hydration has completed.
 * Invalid, missing, non-directory, or realpath-escaping values fail closed to cloneRoot.
 */
export function resolveExistingSubdir(
  cloneRoot: string,
  subdirectory: string | null,
): { cwd: string; warning: string | null } {
  if (!subdirectory || subdirectory.trim() === '') return { cwd: cloneRoot, warning: null }

  let candidate: string
  try {
    candidate = resolveSubdir(cloneRoot, subdirectory)
  } catch (error) {
    return fallbackSubdirectory(cloneRoot, subdirectory, errorMessage(error))
  }

  let stat: ReturnType<typeof statSync>
  try {
    stat = statSync(candidate)
  } catch {
    return fallbackSubdirectory(cloneRoot, subdirectory, '路径不存在')
  }
  if (!stat.isDirectory()) {
    return fallbackSubdirectory(cloneRoot, subdirectory, '路径存在但不是目录')
  }

  try {
    const realCloneRoot = realpathSync(cloneRoot)
    const realCandidate = realpathSync(candidate)
    const relativeRealPath = relative(realCloneRoot, realCandidate)
    if (
      relativeRealPath === '..' ||
      relativeRealPath.startsWith(`..${sep}`) ||
      isAbsolute(relativeRealPath)
    ) {
      return fallbackSubdirectory(cloneRoot, subdirectory, '真实路径超出仓库范围')
    }
  } catch (error) {
    return fallbackSubdirectory(cloneRoot, subdirectory, `真实路径校验失败: ${errorMessage(error)}`)
  }

  return { cwd: candidate, warning: null }
}

function fallbackSubdirectory(
  cloneRoot: string,
  subdirectory: string,
  reason: string,
): { cwd: string; warning: string } {
  return {
    cwd: cloneRoot,
    warning: `配置的工作子目录 \`${subdirectory}\` 无效（${reason}），已回退到仓库根目录。请修正 Repo 配置；初始化脚本不能再负责创建该目录。`,
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/**
 * 解析并准备 local_path 类型的工作目录。
 *
 * 1. 展开 ~ 为 home 目录
 * 2. 安全校验：规范化路径、拒绝 .. 段、拒绝非目录文件
 * 3. 检查目录是否存在，不存在则自动创建（mkdir -p）
 * 4. 返回规范化的绝对路径和错误信息
 *
 * @param localPath - 用户配置的原始 local_path
 * @returns { workdir: string, error: string | null }
 */
export function prepareLocalPath(localPath: string): {
  workdir: string
  error: string | null
} {
  const expanded = expandTilde(localPath)

  // 展开后必须是绝对路径（安全校验）
  if (!isAbsolute(expanded)) {
    return {
      workdir: expanded,
      error: `固定路径必须为绝对路径或 ~ 开头: ${localPath}`,
    }
  }

  // 规范化路径（解析 .. 和 . 段），与 resolveSubdir 的安全姿态对齐
  const normalized = normalize(expanded)

  // 规范化后仍在根目录内（防御路径遍历，如 /foo/../../etc）
  if (!isAbsolute(normalized)) {
    return {
      workdir: normalized,
      error: `固定路径无效（解析后不是绝对路径）: ${localPath}`,
    }
  }

  // 检查路径是否指向文件（而非目录）
  // existsSync 会跟随符号链接；如果指向文件，Agent 无法将其作为 cwd
  try {
    const stat = statSync(normalized, { throwIfNoEntry: false })
    if (stat && !stat.isDirectory()) {
      return {
        workdir: normalized,
        error: `固定路径已存在但是一个文件而非目录: ${normalized}`,
      }
    }
  } catch {
    // stat 失败（权限等）→ 继续，让 mkdirSync 处理
  }

  // 目录不存在 → 自动创建
  if (!existsSync(normalized)) {
    try {
      mkdirSync(normalized, { recursive: true })
      console.log(`[workdir] Created local_path directory: ${normalized}`)
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err)
      console.error(`[workdir] Failed to create local_path directory ${normalized}:`, message)
      return {
        workdir: normalized,
        error: `无法创建固定路径目录: ${message}`,
      }
    }
  }

  return { workdir: normalized, error: null }
}
