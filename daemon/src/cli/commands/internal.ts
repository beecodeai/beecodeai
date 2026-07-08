/**
 * internal 子命令组 — 内部命令，供 daemon/bin wrapper 调用，不对外暴露
 *
 * beecodeai internal guard <git|gh|glab|mcporter> -- <argv...>
 *
 * 约定：
 * - allow → stdout 输出真实二进制路径，exit 0
 * - deny  → stderr 输出拦截原因，exit 126
 * - guard 自身错误 → stderr 输出诊断，exit 127
 *
 * stage 查询走 daemon API（apiCall），task id 用 getAuthorTaskId（env→CWD 兜底）。
 * 当前分支解析用真实 git 绝对路径（resolveRealBin），避免命中 wrapper 递归。
 */

import { execFileSync } from 'node:child_process'
import { resolve } from 'node:path'
import { Command } from 'commander'
import type { GuardTool } from '../../services/command-guard'
import { runGuard } from '../../services/command-guard-runner'
import { resolveRealBin } from '../../services/real-bin'
import { apiCall, getAuthorTaskId } from '../shared'

const GUARD_TOOLS: ReadonlySet<string> = new Set(['git', 'gh', 'glab', 'mcporter'])

/**
 * 用真实 git 解析当前分支；detached HEAD / 非 git 目录 / 查询失败 → null（fail-closed）。
 *
 * @param cwd - git `-C` 生效的目录（相对本进程 cwd 解析）；缺省用本进程 cwd。
 *   必须在命令实际生效的仓库里查分支，否则 `git -C <其它仓库> push` 会误判。
 */
function resolveCurrentBranch(cwd?: string): string | null {
  const git = resolveRealBin('git')
  if (!git) return null
  const dir = cwd ? resolve(process.cwd(), cwd) : process.cwd()
  try {
    const out = execFileSync(git, ['symbolic-ref', '--short', 'HEAD'], {
      cwd: dir,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    })
    return out.trim() || null
  } catch {
    return null
  }
}

/** 查当前 task 的 stage；无 task / API 失败 → null（fail-closed 由 runGuard 处理） */
async function fetchStage(): Promise<string | null> {
  const id = getAuthorTaskId()
  if (!id) return null
  try {
    const task = (await apiCall('task/get', { id })) as { stage?: string | null }
    return task?.stage ?? null
  } catch {
    return null
  }
}

export function registerInternalCommands(program: Command): void {
  const internal = new Command('internal').description('内部命令（供 wrapper 调用，不对外）')

  internal
    .command('guard <tool> [argv...]')
    .description('危险命令 argv 守卫：放行输出真实路径(0)，拦截(126)，错误(127)')
    .allowUnknownOption(true)
    .action(async (tool: string, argv: string[]) => {
      if (!GUARD_TOOLS.has(tool)) {
        process.stderr.write(`guard: 不支持的工具 "${tool}"\n`)
        process.exit(127)
      }

      const outcome = await runGuard(tool as GuardTool, argv, {
        currentBranch: resolveCurrentBranch,
        getStage: fetchStage,
        resolveBin: (t) => resolveRealBin(t),
      })

      if (outcome.stdout) process.stdout.write(`${outcome.stdout}\n`)
      if (outcome.stderr) process.stderr.write(`${outcome.stderr}\n`)
      process.exit(outcome.code)
    })

  program.addCommand(internal, { hidden: true })
}
