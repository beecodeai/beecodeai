/**
 * CodeBuddyRuntime — IRuntime 的 CodeBuddy V2 Session API 实现
 *
 * createSession() 内部构建 CodeBuddy SessionOptions，
 * 然后创建 CodeBuddyRuntimeSession（V2 Session send/stream 包装）。
 *
 * 对标 ClaudeRuntime 的 buildAgentSdkOptions，但使用 CodeBuddy 的原生 API：
 * - Provider 配置通过 Options.env 传递（CodeBuddy 使用 OpenAI API 格式）
 * - systemPrompt 通过 { append } 追加到默认 prompt
 * - permissionMode → 'bypassPermissions'
 *
 * Provider 配置解析见 shared.ts 的 resolveCodeBuddyEnv()：
 * CODEBUDDY_* > OPENAI_*，不 fallback ANTHROPIC_*（不同协议家族）。
 */

import type { SessionOptions } from '@tencent-ai/agent-sdk'
import { buildImageReadGuardHooks } from '../../services/image-read-guard'
import { buildReplyReminderStopHooks } from '../../services/reply-reminder'
import { prependBinDir } from '../../services/session-path'
import { buildSystemPrompt } from '../../services/system-prompt'
import {
  DEFAULT_RUNTIME_CAPABILITIES,
  type IRuntime,
  type IRuntimeSession,
  type RuntimeSessionOptions,
} from '../interface'
import { CodeBuddyRuntimeSession } from './CodeBuddyRuntimeSession'
import { resolveCodeBuddyEnv } from './shared'

/**
 * CodeBuddy session 禁用的交互式工具列表。
 *
 * daemon 启动的 Agent 是无人值守的，无法处理 Plan 审批、Worktree 隔离、
 * 用户问询、定时任务等需要人介入的交互，所以统一禁用。
 */
const CODEBUDDY_DISABLED_TOOLS = [
  'EnterPlanMode',
  'ExitPlanMode',
  'EnterWorktree',
  'LeaveWorktree',
  'AskUserQuestion',
  'CronCreate',
  'CronDelete',
  'CronList',
]

export class CodeBuddyRuntime implements IRuntime {
  readonly id = 'codebuddy'
  readonly name = 'CodeBuddy'
  readonly capabilities = DEFAULT_RUNTIME_CAPABILITIES

  async createSession(opts: RuntimeSessionOptions): Promise<IRuntimeSession> {
    // 从 providerEnv 提取配置（CODEBUDDY_* > OPENAI_*）
    const { apiKey, baseUrl, cleanModel } = resolveCodeBuddyEnv(opts.providerEnv)
    const isBuiltin = !apiKey && !baseUrl

    // 构建 system prompt（如果有 agentContext）
    const systemPrompt = opts.agentContext
      ? { append: buildSystemPrompt(opts.agentContext) }
      : undefined

    // 构建 extraArgs（自配模式注入 provider env，内置模式不需要）
    const extraArgs: SessionOptions['extraArgs'] = isBuiltin
      ? undefined
      : {
          settings: JSON.stringify({
            env: {
              CODEBUDDY_API_KEY: apiKey,
              CODEBUDDY_BASE_URL: baseUrl,
            },
          }),
        }

    // 构建 SessionOptions（对标 buildAgentSdkOptions）
    //
    // 注意：V2 SessionOptions 无 stderr 回调字段（V1 Options 有）。SDK 内部
    // ProcessTransport 会将 CLI stderr 缓冲在 _stderrBuffer 中（最多 4KB），
    // 仅在进程退出时附加到 closeReason。正常运行时 stderr 不实时输出。
    // 运行时错误通过 stream 中的 ErrorMessage（type:'error'）暴露；
    // CLI 启动/崩溃错误只能从进程退出码 + closeReason 诊断。
    // 后续可追踪上游是否给 V2 SessionOptions 加 stderr 回调。
    const sessionOptions: SessionOptions = {
      model: cleanModel || undefined,
      cwd: opts.workdir,
      permissionMode: 'bypassPermissions',
      disallowedTools: CODEBUDDY_DISABLED_TOOLS,
      maxTurns: 500,
      sessionId: opts.sessionId,
      systemPrompt,
      env: {
        PATH: prependBinDir(),
        ...(opts.agentId ? { BEECODEAI_AGENT_ID: opts.agentId } : {}),
        ...(opts.taskId ? { BEECODEAI_TASK_ID: opts.taskId } : {}),
      },
      settingSources: ['user', 'project', 'local'],
      // 自配模式：通过 extraArgs --settings 注入 provider env，以最高优先级覆盖
      // settings 文件中的旧 CODEBUDDY_API_KEY/BASE_URL。settings.env 整体
      // 替换是 session 级隔离的预期行为，hooks/permissions/agents 等非 env
      // settings 通过 settingSources 正常加载。
      // 内置模式：不传 extraArgs，使用 CodeBuddy 登录态的默认配置。
      extraArgs,
      // Daemon hooks（与 ClaudeRuntime 对齐）
      // 服务文件返回 Claude SDK 的 HookCallbackMatcher[]，SessionOptions 期望
      // CodeBuddy SDK 的类型。两者结构完全一致，仅 HookInput 联合成员有微小差异
      //（Claude SDK 多了 PostToolBatchHookInput 等），用 as any 桥接。
      hooks: {
        PreToolUse: [...buildImageReadGuardHooks(opts.providerEnv)] as any,
        Stop: [...buildReplyReminderStopHooks(opts.taskId, opts.agentId)] as any,
      },
      includePartialMessages: false,
    }

    // 延迟 import 避免 Claude 路径加载 CodeBuddy 依赖
    const { unstable_v2_createSession, unstable_v2_resumeSession } = await import(
      '@tencent-ai/agent-sdk'
    )
    // extSessionId 有值 = daemon 恢复已有 session，用 resumeSession 继续
    // resumeSession 是同步构造（不连接），必须 await connect() 触发延迟初始化
    // 来验证 sessionId 真实存在；失败则 fallback 新建，避免 stream 期才抛错打死 session
    let cbSession: ReturnType<typeof unstable_v2_createSession> | undefined
    if (opts.extSessionId) {
      try {
        cbSession = unstable_v2_resumeSession(opts.extSessionId, sessionOptions)
        await cbSession.connect()
      } catch (err) {
        // resume 失败（本地历史被清理/换机器/配置变更）→ 清理失败的 session + fallback 新建
        try {
          cbSession?.close()
        } catch {
          // best-effort
        }
        console.warn(
          `[codebuddy] Failed to resume session ${opts.extSessionId}, falling back to new session:`,
          err instanceof Error ? err.message : String(err),
        )
        cbSession = unstable_v2_createSession(sessionOptions)
      }
    } else {
      cbSession = unstable_v2_createSession(sessionOptions)
    }

    return new CodeBuddyRuntimeSession({
      sessionId: opts.sessionId,
      cbSession: cbSession!,
      input: opts.input,
    })
  }

  /**
   * 检查 session 是否可在 CodeBuddy 端恢复。
   *
   * 查 DB 确认 runtime_session_id 存在（首次 createSession 后由 session-lifecycle 持久化）。
   *
   * 注意：DB 有值 ≠ CodeBuddy 本地数据一定可恢复。createSession() 中 resumeSession
   * 失败时会 fallback 到 createSession（保活，丢失历史），不会打死 session。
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
}
