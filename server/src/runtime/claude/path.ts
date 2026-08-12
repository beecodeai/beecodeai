/**
 * Claude Code 可执行文件查找逻辑
 *
 * 参考 Python 版 SDK 的 _find_cli 实现，按优先级查找：
 * 1. 系统 PATH 中的 claude
 * 2. 常见安装路径列表
 * 3. 如果都找不到，返回 undefined（让 SDK 使用捆绑版本）
 */

import { existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { execFileAsync } from '../../services/exec-utils'

/**
 * 常见的 Claude Code 安装路径列表
 */
const COMMON_CLAUDE_PATHS = [
  '.npm-global/bin/claude',
  '.local/bin/claude',
  'node_modules/.bin/claude',
  '.yarn/bin/claude',
  '.claude/local/claude',
]

const SYSTEM_PATHS = ['/usr/local/bin/claude', '/usr/bin/claude']

/**
 * 查找系统安装的 Claude Code 可执行文件路径
 *
 * 查找顺序：
 * 1. 使用 which 命令查找系统 PATH 中的 claude
 * 2. 检查常见安装路径列表
 *
 * @returns 找到的路径，或 undefined（让 SDK 使用捆绑版本）
 */
export async function findClaudeCodePath(): Promise<string | undefined> {
  // 1. 尝试 which 命令
  try {
    const { stdout } = await execFileAsync('which', ['claude'])
    const path = stdout.trim()
    if (path) {
      return path
    }
  } catch {
    // which 命令失败，继续
  }

  // 2. 检查常见路径
  const home = homedir()
  for (const relPath of COMMON_CLAUDE_PATHS) {
    const fullPath = join(home, relPath)
    if (existsSync(fullPath)) {
      return fullPath
    }
  }

  for (const sysPath of SYSTEM_PATHS) {
    if (existsSync(sysPath)) {
      return sysPath
    }
  }

  // 3. 未找到，返回 undefined
  return undefined
}
