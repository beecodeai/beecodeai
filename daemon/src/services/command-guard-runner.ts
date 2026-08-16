/**
 * command-guard-runner — guard 决策编排（allow/deny/error）
 *
 * 把纯函数 checkArgv 与 I/O（当前分支解析、特权查询、真实二进制查找）组合：
 * - danger → 实时查 task/agent，开启特权的在岗 executor 放行，否则 fail-closed deny
 * - 放行 → 查真实二进制，得到路径 exit 0，找不到 exit 127
 *
 * I/O 全部经 GuardIO 注入，保证可单测；CLI 层负责注入真实实现。
 */
import { checkArgv, type GuardTool, type PushResolveMode } from './command-guard'

/** guard I/O 注入 */
export interface GuardIO {
  /**
   * 解析裸 push / HEAD / @ / 只写 remote 的真实目标分支名（真实 git）。
   * 拿不到 → null（fail-closed）。
   */
  resolvePushTargets: (opts: {
    globalArgs: string[]
    remote?: string
    mode: PushResolveMode
  }) => string[] | null
  /** 查当前 task/agent 的特权授权上下文（无法确认 → null，fail-closed） */
  getPrivilegeAuthorization: () => Promise<PrivilegeAuthorizationContext | null>
  /** 查真实二进制路径（排除 wrapper），找不到 → null */
  resolveBin: (tool: GuardTool) => string | null
}

export interface PrivilegeAuthorizationContext {
  taskStatus: string
  privilegedMode: boolean
  agentId: number | null
  activeAgentIds: number[]
  executorAgentId: number | null
}

/** guard 结果：退出码 + 输出 */
export interface GuardOutcome {
  /** 0=放行 126=拦截 127=guard 自身错误 */
  code: 0 | 126 | 127
  /** 放行时为真实二进制路径（wrapper 用于 exec） */
  stdout?: string
  /** 拦截原因 / 错误诊断 */
  stderr?: string
}

/**
 * 执行 guard 决策。
 *
 * @param tool - 工具名
 * @param argv - shell 已解析好的参数（不含工具名）
 * @param io - I/O 注入
 */
export async function runGuard(
  tool: GuardTool,
  argv: string[],
  io: GuardIO,
): Promise<GuardOutcome> {
  const result = checkArgv(tool, argv, { resolvePushTargets: io.resolvePushTargets })

  if (result.danger) {
    const authorization = await io.getPrivilegeAuthorization().catch(() => null)
    if (authorization?.taskStatus !== 'open' || !authorization?.agentId) {
      return { code: 126, stderr: '无法确认当前任务权限，危险操作已拒绝。' }
    }
    if (
      authorization.executorAgentId !== authorization.agentId ||
      !authorization.activeAgentIds.includes(authorization.agentId)
    ) {
      return { code: 126, stderr: '当前Agent不是任务执行者，危险操作已拒绝。' }
    }
    if (!authorization.privilegedMode) {
      return { code: 126, stderr: '当前任务未开启特权，危险操作已拒绝。' }
    }
  }

  // 放行：查真实二进制供 wrapper exec
  const real = io.resolveBin(tool)
  if (!real) {
    return { code: 127, stderr: `guard: 找不到 ${tool} 的真实可执行文件（PATH 中仅有 wrapper？）` }
  }
  return { code: 0, stdout: real }
}
