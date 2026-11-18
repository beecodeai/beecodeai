/**
 * __internal 子命令组 — 内部命令，供 daemon/bin wrapper 调用，不对外暴露
 *
 * beecodeai __internal guard <git|gh|glab|mcporter|tea> -- <argv...>
 *
 * 约定：
 * - allow → stdout 输出真实二进制路径，exit 0
 * - deny  → stderr 输出拦截原因，exit 126
 * - guard 自身错误 → stderr 输出诊断，exit 127
 *
 * merge 授权查询固定直连中心 Server（serverApiCall），task/agent id 来自 session context。
 * 当前分支解析用真实 git 绝对路径（resolveRealBin），避免命中 wrapper 递归。
 */

import { execFileSync } from 'node:child_process'
import { buildId } from '../build-id'
import type { GuardTool } from '../services/command-guard'
import { runGuard } from '../services/command-guard-runner'
import { resolveRealBin } from '../services/real-bin'
import { CliRuntime } from './runtime'
import { createCliCommandServices } from './runtime-services'

const GUARD_TOOLS: ReadonlySet<string> = new Set(['git', 'gh', 'glab', 'mcporter', 'tea'])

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
async function fetchPrivilegeAuthorization(services: ReturnType<typeof createCliCommandServices>) {
  const id = services.getAuthorTaskId()
  if (!id) return null
  try {
    const task = (await services.serverApiCall('task/get', { id })) as {
      status?: string
      privilegedMode?: boolean
      privilegedExecutor?: boolean
      agentIds?: number[]
      executorAgentId?: number | null
    }
    return {
      taskStatus: task.status ?? 'unknown',
      // 服务端算好的唯一判定（open + 有负责人 + executor + 在册 + 开特权），daemon 不再复刻规则。
      privilegedExecutor: task.privilegedExecutor === true,
      agentId: services.getAgentId(),
      activeAgentIds: Array.isArray(task.agentIds) ? task.agentIds : [],
      executorAgentId: task.executorAgentId ?? null,
      privilegedMode: task.privilegedMode === true,
    }
  } catch {
    return null
  }
}

export type GuardInvocation =
  | { kind: 'execute'; tool: GuardTool; argv: string[] }
  | { kind: 'help' }
  | { kind: 'version' }
  | { kind: 'error'; message: string }

const GUARD_HELP = `Usage: beecodeai __internal guard [options] <tool> [argv...]

危险命令 argv 守卫：放行输出真实路径(0)，拦截(126)，错误(127)

Options:
  -h, --help  display help for command
`

export function parseGuardInvocation(argv: readonly string[]): GuardInvocation {
  const separator = argv.indexOf('--')
  const prefix = separator >= 0 ? argv.slice(0, separator) : argv
  const opaqueArgv = separator >= 0 ? argv.slice(separator + 1) : null
  const filtered = prefix.filter((value) => value !== '--json')
  const guardIndex = filtered.indexOf('guard')
  const guardArgs = guardIndex >= 0 ? filtered.slice(guardIndex + 1) : []

  if (guardArgs.includes('--version') || guardArgs.includes('-V')) return { kind: 'version' }
  if (guardArgs.includes('--help') || guardArgs.includes('-h')) return { kind: 'help' }

  const tool = guardArgs[0]
  if (!tool) return { kind: 'error', message: "error: missing required argument 'tool'" }
  if (!GUARD_TOOLS.has(tool)) {
    return { kind: 'error', message: `guard: 不支持的工具 "${tool}"` }
  }

  return {
    kind: 'execute',
    tool: tool as GuardTool,
    argv: opaqueArgv ?? guardArgs.slice(1),
  }
}

export async function runGuardEntry(argv: readonly string[]): Promise<void> {
  const invocation = parseGuardInvocation(argv)
  if (invocation.kind === 'help') {
    process.stdout.write(GUARD_HELP)
    return
  }
  if (invocation.kind === 'version') {
    process.stdout.write(`${buildId ?? '开发构建'}\n`)
    return
  }
  if (invocation.kind === 'error') {
    process.stderr.write(`${invocation.message}\n`)
    process.exitCode = invocation.message.startsWith('error:') ? 1 : 127
    return
  }

  const runtime = new CliRuntime({
    argv,
    env: { ...process.env },
    fetch,
    stdout: process.stdout,
    stderr: process.stderr,
  })
  const services = createCliCommandServices(runtime)
  const outcome = await runGuard(invocation.tool, invocation.argv, {
    resolvePushTargets,
    getPrivilegeAuthorization: () => fetchPrivilegeAuthorization(services),
    resolveBin: (tool) => resolveRealBin(tool),
  })
  if (outcome.stdout) process.stdout.write(`${outcome.stdout}\n`)
  if (outcome.stderr) process.stderr.write(`${outcome.stderr}\n`)
  process.exitCode = outcome.code
}
