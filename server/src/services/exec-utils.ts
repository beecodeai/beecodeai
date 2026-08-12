/**
 * 共享工具：执行命令、路径常量、超时常量。
 *
 * 所有 clone/cache 相关模块的公共依赖，放在依赖链最底层。
 */

import { execFile } from 'node:child_process'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { getBeecodeaiDir } from '../env-config'

export const execFileAsync = promisify(execFile)

export const CACHE_DIR = join(getBeecodeaiDir(), '.cache')

// 基准仓库操作超时（初始 clone、fetch，涉及网络，给更多时间）
export const CACHE_CLONE_TIMEOUT_MS = 180_000

// 工作目录克隆超时（CoW/引用克隆/完整克隆，本地为主）
export const WORKDIR_CLONE_TIMEOUT_MS = 120_000

// 项目根目录及 bin 目录（用于 PATH 注入）
const __filename = fileURLToPath(import.meta.url)
const __dirname = dirname(__filename)
const PROJECT_DIR = join(__dirname, '..', '..')
export const BIN_DIR = join(PROJECT_DIR, 'bin')

/**
 * 校验 git_url 是否安全。
 *
 * 白名单策略：只允许 Git 官方文档列出的传输协议。
 * 拒绝 ext::（RCE 载体）、ftp://（安全性差且极少使用）、以 - 开头的值（选项注入）。
 *
 * @param url - 待校验的 git_url
 * @returns null 表示通过，非 null 为错误信息
 */
export function validateGitUrl(url: string): string | null {
  // 拒绝以 - 开头的值（防止选项注入，深度防御）
  if (url.startsWith('-')) {
    return `git_url 不能以 "-" 开头: ${url}`
  }

  // 允许本地绝对路径（Git 原生支持）
  if (url.startsWith('/')) return null

  // 白名单 scheme（Git 官方文档列出的安全传输协议）
  // 排除 ftp://ftps://（安全性差且极少使用）和 ext::（RCE 载体）
  const ALLOWED_SCHEMES = ['https://', 'http://', 'git@', 'ssh://', 'git://', 'file://']

  const allowed = ALLOWED_SCHEMES.some((scheme) => url.startsWith(scheme))
  if (!allowed) {
    return `不支持的 git_url 格式。允许: ${ALLOWED_SCHEMES.join(', ')}，或本地绝对路径`
  }

  return null
}
