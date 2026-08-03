/**
 * command-guard-runner — guard 决策编排（allow/deny/error）
 *
 * 把纯函数 checkArgv 与 I/O（当前分支解析、stage 查询、真实二进制查找）组合：
 * - danger 且需 merge 授权 → 惰性查 task/agent，prmerge 的在岗 executor 放行，否则 fail-closed deny
 * - danger 且无条件 → deny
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
  /** 查当前 task/agent 的直接 merge 授权上下文（无法确认 → null，fail-closed） */
  getMergeAuthorization: () => Promise<MergeAuthorizationContext | null>
  /** 查真实二进制路径（排除 wrapper），找不到 → null */
  resolveBin: (tool: GuardTool) => string | null
}

export interface MergeAuthorizationContext {
  stage: string | null
  taskStatus: string
  agentId: string | null
  activeAgentIds: string[]
  executorAgentId: string | null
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

/** stage 授权放行值 */
const AUTHORIZED_STAGE = 'prmerge'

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
    if (result.needsStageAuth) {
      // 惰性：仅 merge 类命中才查 task/agent 授权上下文
      const authorization = await io.getMergeAuthorization()
      if (!authorization) {
        return {
          code: 126,
          stderr: `${result.reason ?? '危险命令被拦截'} （无法确认当前 task/agent，已 fail-closed 拦截）`,
        }
      }
      if (authorization.stage !== AUTHORIZED_STAGE) {
        const detail =
          authorization.stage === null
            ? '（无法确认当前 task/stage，已 fail-closed 拦截）'
            : `（当前 stage=${authorization.stage}）`
        return { code: 126, stderr: `${result.reason ?? '危险命令被拦截'} ${detail}` }
      }
      if (authorization.taskStatus !== 'open') {
        return { code: 126, stderr: '任务已关闭，禁止执行 PR/MR 合并。' }
      }
      if (!authorization.agentId || !authorization.activeAgentIds.includes(authorization.agentId)) {
        return { code: 126, stderr: '只有当前在岗 executor 可以执行 PR/MR 合并。' }
      }
      if (authorization.executorAgentId !== authorization.agentId) {
        return { code: 126, stderr: '只有当前 Task 的 executor 可以执行 PR/MR 合并。' }
      }
      // stage=prmerge 且当前 Agent 是在岗 executor → 已授权，落到放行分支
    } else {
      return { code: 126, stderr: result.reason ?? '危险命令被拦截' }
    }
  }

  // 放行：查真实二进制供 wrapper exec
  const real = io.resolveBin(tool)
  if (!real) {
    return { code: 127, stderr: `guard: 找不到 ${tool} 的真实可执行文件（PATH 中仅有 wrapper？）` }
  }
  return { code: 0, stdout: real }
}
