/**
 * 共享工具：执行命令、路径常量、超时常量。
 *
 * 所有 clone/cache 相关模块的公共依赖，放在依赖链最底层。
 */

import { execFile } from 'node:child_process'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'

export const execFileAsync = promisify(execFile)

export const CACHE_DIR = join(homedir(), '.beecodeai-v4', '.cache')

// 基准仓库操作超时（初始 clone、fetch，涉及网络，给更多时间）
export const CACHE_CLONE_TIMEOUT_MS = 180_000

// 工作目录克隆超时（CoW/引用克隆/完整克隆，本地为主）
export const WORKDIR_CLONE_TIMEOUT_MS = 120_000

// 项目根目录及 bin 目录（用于 PATH 注入）
const __filename = fileURLToPath(import.meta.url)
const __dirname = dirname(__filename)
const PROJECT_DIR = join(__dirname, '..', '..')
export const BIN_DIR = join(PROJECT_DIR, 'bin')
