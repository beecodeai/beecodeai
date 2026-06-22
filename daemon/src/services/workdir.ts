/**
 * 工作目录准备
 *
 * 提供工作目录创建、Git clone、init.sh 执行等功能。
 * clone 使用优化的三级降级策略（CoW → 引用 → 完整）。
 */

import { exec } from 'node:child_process'
import { existsSync, mkdirSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { cloneRepoOptimized } from './clone-strategy'
import { BIN_DIR } from './exec-utils'

const execAsync = promisify(exec)

/**
 * 准备工作目录（同步创建目录）。
 *
 * 只负责创建目录，不执行 clone 或 init.sh。
 * 返回工作目录的绝对路径。
 */
export function prepareWorkdir(agentId: string, taskId: string): string {
  const abs = join(homedir(), '.beecodeai', 'workdirs', agentId, taskId)
  mkdirSync(abs, { recursive: true })
  return abs
}

/**
 * 克隆代码库到工作目录。
 *
 * 使用优化的克隆策略（CoW → 引用克隆 → 完整克隆），自动降级。
 * 失败时返回错误信息字符串，不抛出异常。
 *
 * @returns 成功返回 null，失败返回错误信息（包括 cache 更新失败的 warning）
 */
export async function cloneRepo(
  workdir: string,
  repo: { id: string; git_url: string | null; branch: string },
): Promise<string | null> {
  if (!repo.git_url) return null

  const gitDir = join(workdir, '.git')
  if (existsSync(gitDir)) return null

  try {
    const warning = await cloneRepoOptimized(workdir, repo.id, repo.git_url, repo.branch)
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
 * 运行初始化脚本。
 *
 * 检查 .beecodeai/init.sh 是否存在，存在则执行。
 * 失败时返回错误信息字符串，不抛出异常。
 *
 * @returns 成功返回 null，失败返回错误信息
 */
export async function runInitScript(
  workdir: string,
  agentId: string,
  taskId: string,
): Promise<string | null> {
  const scriptPath = join(workdir, '.beecodeai', 'init.sh')

  if (!existsSync(scriptPath)) return null

  try {
    await execAsync('./.beecodeai/init.sh', {
      cwd: workdir,
      timeout: 120_000,
      env: {
        ...process.env,
        BEECODEAI_AGENT_ID: agentId,
        BEECODEAI_TASK_ID: taskId,
        PATH: `${BIN_DIR}:${process.env.PATH}`,
      },
    })
    return null
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    console.error(`[workdir] init.sh failed in ${workdir}:`, message)
    return message
  }
}

/**
 * 准备工作目录（clone + init）。
 *
 * 独立函数，便于测试。
 * 克隆成功（workdir 有 .git）就跑 init，即使 cache 更新失败（warning）。
 *
 * @returns 错误信息数组（可能为空）
 */
export async function prepareWorkdirForAgent(
  workdir: string,
  repo: { id: string; git_url: string | null; branch: string },
  agentId: string,
  taskId: string,
): Promise<string[]> {
  const errors: string[] = []

  const cloneError = await cloneRepo(workdir, repo)
  if (cloneError) errors.push(cloneError)
  // 克隆成功（workdir 有 .git）就跑 init，即使 cache 更新失败（warning）
  if (existsSync(join(workdir, '.git'))) {
    const initError = await runInitScript(workdir, agentId, taskId)
    if (initError) errors.push(initError)
  }

  return errors
}
