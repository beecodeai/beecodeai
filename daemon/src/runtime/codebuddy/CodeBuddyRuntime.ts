/**
 * CodeBuddyRuntime — IRuntime 的 CodeBuddy V1 Query API 实现
 *
 * createSession() 内部构建 CodeBuddy V1 Options，然后创建
 * CodeBuddyRuntimeSession（基于 TurnOrientedSession，每轮一个 V1 query）。
 *
 * 对标 ClaudeRuntime 的 buildAgentSdkOptions，但使用 CodeBuddy 的原生 API：
 * - Provider 配置通过 Options.env 传递（CodeBuddy 使用 OpenAI API 格式）
 * - systemPrompt 通过 { append } 追加到默认 prompt
 * - permissionMode → 'bypassPermissions'
 * - stderr 通过 Options.stderr 原生转发（V1 原生支持，无需 V2 的私有字段 hack）
 *
 * Provider 配置解析见 shared.ts 的 resolveCodeBuddyEnv()：
 * CODEBUDDY_* > OPENAI_*，不 fallback ANTHROPIC_*（不同协议家族）。
 */

import type { HookCallbackMatcher, Options } from '@tencent-ai/agent-sdk'
import type { RuntimeCapabilities } from '../../resources/interface'
import { buildImageReadGuardHooks } from '../../services/image-read-guard'
import { buildBeecodeaiContextEnv, prependBinDir } from '../../services/session-path'
import { buildSystemPrompt } from '../../services/system-prompt'
import type { IRuntime, IRuntimeSession, RuntimeSessionOptions } from '../interface'
import { CodeBuddyRuntimeSession } from './CodeBuddyRuntimeSession'
import { resolveCodeBuddyEnv } from './shared'

/**
 * CodeBuddy session 禁用的交互式工具列表。
 *
 * daemon 启动的 Agent 是无人值守的，无法处理 Plan 审批、Worktree 隔离、
 * 用户问询等需要人介入的交互，所以统一禁用。
 */
const CODEBUDDY_DISABLED_TOOLS = [
  'EnterPlanMode',
  'ExitPlanMode',
  'EnterWorktree',
  'LeaveWorktree',
  'AskUserQuestion',
  // These tools use CodeBuddy platform services or require a local interactive UI.
  // Daemon sessions must only depend on their configured model provider.
  'WebFetch',
  'WebSearch',
  'ImageGen',
  'ImageEdit',
  'VideoGen',
  'WeChatReply',
  'WeComReply',
  'ComputerUse',
  'Workflow',
]

/**
 * CodeBuddy 资源管控能力声明。
 *
 * CodeBuddy CLI 进程由 V1 Query 内部 spawn，CLI 子进程自动继承 cgroup，
 * 故支持 attach-pid 隔离 + cgroup.kill 硬杀 + cgroup 指标读取。
 * 每轮 query 是新 CLI 进程，PID 在 launchTurn 内 attach 到 session cgroup。
 *
 * 实际是否生效由 ResourceGuard 探测决定（Noop 环境自动降级）。
 */
const CODEBUDDY_CAPABILITIES: RuntimeCapabilities = {
  processIsolation: 'attach-pid',
  hardKill: true,
  resourceStats: true,
}

export class CodeBuddyRuntime implements IRuntime {
  readonly id = 'codebuddy'
  readonly name = 'CodeBuddy'
  readonly capabilities = CODEBUDDY_CAPABILITIES

  async createSession(opts: RuntimeSessionOptions): Promise<IRuntimeSession> {
    // 从 providerEnv 提取配置（CODEBUDDY_* > OPENAI_*）
    const { apiKey, baseUrl, cleanModel } = resolveCodeBuddyEnv(opts.providerEnv)
    const isBuiltin = !apiKey && !baseUrl

    // 构建 system prompt（如果有 agentContext）
    const systemPrompt = opts.agentContext
      ? { append: buildSystemPrompt(opts.agentContext) }
      : undefined

    // CodeBuddy 的 --settings env 会覆盖 Options.env。自配 provider 必须在两处
    // 注入 daemon CLI 路径与任务身份，避免子进程解析到宿主机的其他 beecodeai CLI。
    const runtimeEnv = {
      PATH: prependBinDir(),
      // CodeBuddy Bash 不会直接继承 CLI 的 PATH；仅此变量会显式传递路径前缀。
      WORKBUDDY_EXTRA_PATHS: prependBinDir(''),
      ...buildBeecodeaiContextEnv({
        agentId: opts.agentId,
        taskId: opts.taskId,
      }),
    }

    // 构建 extraArgs（自配模式注入 provider env，内置模式不需要）
    const extraArgs: Options['extraArgs'] = isBuiltin
      ? undefined
      : {
          settings: JSON.stringify({
            env: {
              ...runtimeEnv,
              CODEBUDDY_API_KEY: apiKey,
              CODEBUDDY_BASE_URL: baseUrl,
            },
          }),
        }

    // 构建 V1 Options（对标 buildAgentSdkOptions）。
    // 不含 sessionId/resume：由 CodeBuddyRuntimeSession 按轮填充
    // （首轮 new/resume，后续轮统一 resume 同一 session）。
    const baseOptions: Options = {
      model: cleanModel || undefined,
      cwd: opts.workdir,
      permissionMode: 'bypassPermissions',
      disallowedTools: CODEBUDDY_DISABLED_TOOLS,
      maxTurns: 500,
      systemPrompt,
      env: runtimeEnv,
      settingSources: ['user', 'project', 'local'],
      // 自配模式：通过 extraArgs --settings 注入 provider env，以最高优先级覆盖
      // settings 文件中的旧 CODEBUDDY_API_KEY/BASE_URL。settings.env 整体
      // 替换是 session 级隔离的预期行为，hooks/permissions/agents 等非 env
      // settings 通过 settingSources 正常加载。
      // 内置模式：不传 extraArgs，使用 CodeBuddy 登录态的默认配置。
      extraArgs,
      // Daemon hooks（与 ClaudeRuntime 对齐）
      // 服务文件返回 Claude SDK 的 HookCallbackMatcher[]，Options 期望
      // CodeBuddy SDK 的类型。两者结构完全一致，仅 HookInput 联合成员有微小差异
      //（Claude SDK 多了 PostToolBatchHookInput 等），用 as unknown as 桥接。
      hooks: {
        PreToolUse: [
          ...buildImageReadGuardHooks(opts.providerEnv),
        ] as unknown as HookCallbackMatcher[],
      },
      includePartialMessages: false,
      // V1 Options 原生支持 stderr 回调，将 CLI 子进程 stderr 实时转发到
      // daemon 日志（日志格式与 Claude Runtime 一致）。
      stderr: (data: string): void => {
        const text = data.endsWith('\n') ? data.slice(0, -1) : data
        for (const line of text.split('\n')) {
          if (line) console.error(`[sdk:stderr session=${opts.sessionId}] ${line}`)
        }
      },
    }

    const codebuddySessionId = opts.extSessionId ?? opts.sessionId
    const initialMode = opts.extSessionId ? 'resume' : 'new'

    return new CodeBuddyRuntimeSession({
      sessionId: opts.sessionId,
      baseOptions,
      codebuddySessionId,
      initialMode,
      resourceScope: opts.resourceScope,
      // fallback 到新 session 后，把真实生效的 CodeBuddy session id 持久化到
      // DB 的 runtime_session_id（最佳努力；失败不影响本次 turn）。
      persistSessionId: async (id: string) => {
        try {
          const { getDatabase } = await import('../../db/database')
          const { updateRuntimeSessionId } = await import('../../db/sessions')
          updateRuntimeSessionId(getDatabase(), opts.sessionId, id)
        } catch (e) {
          console.error(`[codebuddy] failed to persist fallback session id ${id}: ${String(e)}`)
        }
      },
    })
  }

  /**
   * 检查 session 是否可在 CodeBuddy 端恢复。
   *
   * 查 DB 确认 runtime_session_id 存在（首次 createSession 后由 session-lifecycle 持久化）。
   *
   * 注意：DB 有值 ≠ CodeBuddy 本地数据一定可恢复。launchTurn 内 resume 失败时会
   * fallback 到新建 session（保活，丢失历史），不会打死 session。
   */
  async canResume(daemonSessionId: string, _workdir: string): Promise<boolean> {
    try {
      const { getDatabase } = await import('../../db/database')
      const { getSession } = await import('../../db/sessions')
      const db = getDatabase()
      const extSessionId = getSession(db, daemonSessionId)?.runtime_session_id
      return !!extSessionId
    } catch {
      return false
    }
  }

  async getVersion(): Promise<string | undefined> {
    try {
      const { exec } = await import('node:child_process')
      const { promisify } = await import('node:util')
      const execAsync = promisify(exec)
      const { stdout } = await execAsync('codebuddy --version')
      return stdout.trim()
    } catch {
      return undefined
    }
  }
}
