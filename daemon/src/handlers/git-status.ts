/**
 * Git 状态读取 — 获取工作目录的分支和文件状态
 */
import { execSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { join } from 'node:path'

export interface GitInfo {
  branch: string
  isClean: boolean
  statusText: string
}

/**
 * 读取工作目录的 Git 信息。
 * 无 .git 目录或命令失败时返回 undefined。
 */
export function getGitInfo(workDir: string): GitInfo | undefined {
  if (!existsSync(join(workDir, '.git'))) return undefined

  try {
    const branch = execSync('git rev-parse --abbrev-ref HEAD', {
      cwd: workDir,
      encoding: 'utf-8',
      timeout: 5000,
    }).trim()

    const statusText = execSync('git status --short', {
      cwd: workDir,
      encoding: 'utf-8',
      timeout: 5000,
    }).trim()

    return {
      branch,
      isClean: statusText === '',
      statusText,
    }
  } catch {
    return undefined
  }
}
