/**
 * __internal 子命令组 — 内部命令，供 daemon/bin wrapper 调用，不对外暴露
 *
 * beecodeai __internal guard <git|gh|glab|mcporter> -- <argv...>
 *
 * 约定：
 * - allow → stdout 输出真实二进制路径，exit 0
 * - deny  → stderr 输出拦截原因，exit 126
 * - guard 自身错误 → stderr 输出诊断，exit 127
 *
 * merge 授权查询固定直连中心 Server（serverApiCall），task/agent id 来自 session context。
 * 当前分支解析用真实 git 绝对路径（resolveRealBin），避免命中 wrapper 递归。
 */

import { execFileSync, spawnSync } from 'node:child_process'
import { Command } from 'commander'
import type { GuardTool } from '../../services/command-guard'
import { runGuard } from '../../services/command-guard-runner'
import { resolveRealBin } from '../../services/real-bin'
import { getAgentId, getAuthorTaskId, serverApiCall } from '../shared'

const GUARD_TOOLS: ReadonlySet<string> = new Set(['git', 'gh', 'glab', 'mcporter'])

/** 把 ref 归一化为短分支名：refs/heads/main → main；origin/feature/x → feature/x */
function shortBranch(ref: string): string {
  if (ref.startsWith('refs/heads/')) return ref.slice('refs/heads/'.length)
  // @{push} 输出形如 origin/feature/x：剥离第一个路径段（remote 名）
  const slash = ref.indexOf('/')
  return slash >= 0 ? ref.slice(slash + 1) : ref
}

/**
 * 解析裸 push / HEAD / @ / 只写 remote 的真实目标分支名，交给真实 git 计算。
 *
 * 带原始 git 全局参数（-C/--git-dir/--work-tree）保留仓库上下文：
 * - mode='current-branch-refspec'（命令行有 HEAD/@ refspec）：目标就是当前 HEAD 分支，
 *   忽略 remote.push/@{push}（命令行 refspec 覆盖配置，实测 dry-run 证实）。
 * - mode='remote-default'（裸 push / 只写 remote，无 refspec）：
 *   1. 显式 remote 且配了 `remote.<remote>.push`：按其目标端判断（通配 * → null）。
 *   2. 否则 `rev-parse --abbrev-ref '@{push}'`（尊重 push.default/upstream/pushRemote）。
 *   3. 兜底当前分支名（无 upstream 时 simple/current 推同名）。
 * 拿不到 → null（fail-closed）。
 */
export function resolvePushTargets(
  opts: {
    globalArgs: string[]
    remote?: string
    mode: 'remote-default' | 'current-branch-refspec'
  },
  wrappersDir?: string,
): string[] | null {
  const git = resolveRealBin('git', { wrappersDir })
  if (!git) return null
  const run = (args: string[]): string | null => {
    try {
      return execFileSync(git, [...opts.globalArgs, ...args], {
        cwd: process.cwd(),
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
      }).trim()
    } catch {
      return null
    }
  }

  // HEAD/@ 命令行 refspec：目标就是当前分支，忽略 remote.push/@{push}
  if (opts.mode === 'current-branch-refspec') {
    const cur = run(['symbolic-ref', '--short', 'HEAD'])
    return cur ? [cur] : null
  }

  // remote-default：1. 显式 remote 的 push refspec 配置
  if (opts.remote) {
    const cfg = run(['config', '--get-all', `remote.${opts.remote}.push`])
    if (cfg) {
      const targets: string[] = []
      for (const line of cfg.split('\n').filter(Boolean)) {
        const colon = line.lastIndexOf(':')
        if (colon < 0) return null // matching/无目标端 → 无法定位
        const dst = line.slice(colon + 1)
        if (dst.includes('*')) return null // 通配 → 无法定位
        targets.push(shortBranch(dst))
      }
      return targets.length > 0 ? targets : null
    }
  }

  // 2. @{push}（git 自身计算的 push 目标）
  const pushRef = run(['rev-parse', '--abbrev-ref', '@{push}'])
  if (pushRef) return [shortBranch(pushRef)]

  // 3. 兜底当前分支名（无 upstream 时 simple/current 推同名）
  const cur = run(['symbolic-ref', '--short', 'HEAD'])
  if (cur) return [cur]

  return null
}

/** 查当前 task/agent 的特权授权上下文；失败 → null（fail-closed）。 */
async function fetchPrivilegeAuthorization() {
  const id = getAuthorTaskId()
  if (!id) return null
  try {
    const task = (await serverApiCall('task/get', { id })) as {
      status?: string
      privilegedMode?: boolean
      agentIds?: number[]
      executorAgentId?: number | null
    }
    return {
      taskStatus: task.status ?? 'unknown',
      privilegedMode: task.privilegedMode === true,
      agentId: getAgentId(),
      activeAgentIds: Array.isArray(task.agentIds) ? task.agentIds : [],
      executorAgentId: task.executorAgentId ?? null,
    }
  } catch {
    return null
  }
}

export function registerInternalCommands(program: Command): void {
  const internal = new Command('__internal').description('内部命令（供 wrapper 调用，不对外）')

  internal
    .command('worker')
    .requiredOption('--session-id <id>')
    .requiredOption('--daemon-url <url>')
    .action(async (options: { sessionId: string; daemonUrl: string }) => {
      const { runWorkerEntry } = await import('../../runtime/worker/worker-entry')
      await runWorkerEntry(['--session-id', options.sessionId, '--daemon-url', options.daemonUrl])
    })

  internal
    .command('worker-gate')
    .requiredOption('--session-id <id>')
    .requiredOption('--daemon-url <url>')
    .argument('<command...>')
    .allowUnknownOption(true)
    .action(async (command: string[], options: { sessionId: string; daemonUrl: string }) => {
      const { runWorkerGateEntry } = await import('../../runtime/worker/worker-gate-entry')
      await runWorkerGateEntry([
        '--session-id',
        options.sessionId,
        '--daemon-url',
        options.daemonUrl,
        '--',
        ...command,
      ])
    })

  internal
    .command('guard-exec <tool> [argv...]')
    .description('macOS 单 EXE alias 守卫并执行真实工具')
    .requiredOption('--wrappers-dir <path>')
    .allowUnknownOption(true)
    .action(async (tool: string, argv: string[], options: { wrappersDir: string }) => {
      if (!GUARD_TOOLS.has(tool)) {
        process.stderr.write(`guard: 不支持的工具 "${tool}"\n`)
        process.exit(127)
      }

      const outcome = await runGuard(tool as GuardTool, argv, {
        resolvePushTargets: (input) => resolvePushTargets(input, options.wrappersDir),
        getPrivilegeAuthorization: fetchPrivilegeAuthorization,
        resolveBin: (t) => resolveRealBin(t, { wrappersDir: options.wrappersDir }),
      })
      if (outcome.code !== 0 || !outcome.stdout) {
        if (outcome.stderr) process.stderr.write(`${outcome.stderr}\n`)
        process.exit(outcome.code)
      }

      const child = spawnSync(outcome.stdout, argv, { stdio: 'inherit' })
      if (child.error) {
        process.stderr.write(`guard: 无法执行 ${tool}: ${child.error.message}\n`)
        process.exit(127)
      }
      if (child.signal) {
        process.kill(process.pid, child.signal)
        return
      }
      process.exit(child.status ?? 1)
    })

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
        resolvePushTargets,
        getPrivilegeAuthorization: fetchPrivilegeAuthorization,
        resolveBin: (t) => resolveRealBin(t),
      })

      if (outcome.stdout) process.stdout.write(`${outcome.stdout}\n`)
      if (outcome.stderr) process.stderr.write(`${outcome.stderr}\n`)
      process.exit(outcome.code)
    })

  program.addCommand(internal, { hidden: true })
}
