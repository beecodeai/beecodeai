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

import type { HookCallbackMatcher, SessionOptions } from '@tencent-ai/agent-sdk'
import type { RuntimeCapabilities } from '../../resources/interface'
import { buildImageReadGuardHooks } from '../../services/image-read-guard'
import { buildReplyReminderStopHooks } from '../../services/reply-reminder'
import { prependBinDir } from '../../services/session-path'
import { buildSystemPrompt } from '../../services/system-prompt'
import type { IRuntime, IRuntimeSession, RuntimeSessionOptions } from '../interface'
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

/**
 * 运行时注入 CodeBuddy Session 的 stderr 回调，将 CLI 子进程 stderr
 * 实时转发到 daemon 日志（日志格式与 Claude Runtime 一致）。
 *
 * V2 SessionOptions 缺少 stderr 回调字段（V1 Options 有），但 SDK 内部
 * ProcessTransport 已支持 options.stderr 实时转发。此处通过运行时访问
 * private _transport 注入回调，弥补类型声明缺口。
 *
 * 时序保证：createSession()/resumeSession() 仅创建 transport 未启动进程，
 * 注入在进程 spawn 之前完成，不会丢失 stderr 数据。
 */
function installCodeBuddyStderr(cbSession: unknown, sessionId: string): void {
  try {
    const transport = (cbSession as Record<string, unknown>)?._transport
    if (transport && typeof transport === 'object' && 'options' in transport) {
      ;((transport as Record<string, unknown>).options as Record<string, unknown>).stderr = (
        data: string,
      ): void => {
        const text = data.endsWith('\n') ? data.slice(0, -1) : data
        for (const line of text.split('\n')) {
          if (line) console.error(`[sdk:stderr session=${sessionId}] ${line}`)
        }
      }
    }
  } catch {
    // best-effort: stderr 注入失败不应影响 session 创建
  }
}

/**
 * CodeBuddy 资源管控能力声明。
 *
 * CodeBuddy CLI 进程通过 ProcessTransport 内部 spawn，SDK 未暴露 spawn 钩子，
 * 但可通过私有字段 (cbSession as any)._transport.process.pid 获取 PID 后
 * attachPid 挂入 session cgroup。CLI 子进程自动继承，故支持 attach-pid 隔离 +
 * cgroup.kill 硬杀 + cgroup 指标读取。
 *
 * 实际是否生效由 ResourceGuard 探测决定（Noop 环境自动降级）。
 *
 * 注意：_transport / process 是 SDK 内部私有字段（@tencent-ai/agent-sdk），
 * SDK 升级时需验证字段名未变更。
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
    // stderr 实时转发通过 installCodeBuddyStderr() 运行时注入 SDK 内部
    // ProcessTransport.options.stderr 实现（V2 SessionOptions 缺失此字段）。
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
        ...(process.env.PORT ? { BEECODEAI_PORT: process.env.PORT } : {}),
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
      //（Claude SDK 多了 PostToolBatchHookInput 等），用 as unknown as 桥接。
      hooks: {
        PreToolUse: [
          ...buildImageReadGuardHooks(opts.providerEnv),
        ] as unknown as HookCallbackMatcher[],
        Stop: [
          ...buildReplyReminderStopHooks(opts.taskId, opts.agentId),
        ] as unknown as HookCallbackMatcher[],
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
    let resumeConnected = false
    if (opts.extSessionId) {
      try {
        cbSession = unstable_v2_resumeSession(opts.extSessionId, sessionOptions)
        installCodeBuddyStderr(cbSession, opts.sessionId)
        await cbSession.connect()
        resumeConnected = true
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
        installCodeBuddyStderr(cbSession, opts.sessionId)
      }
    } else {
      cbSession = unstable_v2_createSession(sessionOptions)
      installCodeBuddyStderr(cbSession, opts.sessionId)
    }

    // resume 成功 → 立即 attach PID 到 cgroup（fail-closed）。
    // connect() 已启动 CLI 进程，如果 cgroup 写入失败，session 不应继续运行。
    // 新的 createSession 未经 connect，_transport.process.pid 不存在，自动跳过。
    if (resumeConnected && opts.resourceScope) {
      // biome-ignore lint/suspicious/noExplicitAny: private SDK field _transport has no public API
      const transport = (cbSession as any)._transport as { process?: { pid?: number } } | undefined
      if (transport?.process?.pid !== undefined) {
        try {
          await opts.resourceScope.attachPid(transport.process.pid)
        } catch (attachErr: unknown) {
          console.error(
            `[codebuddy] attachPid failed on resume for session ${opts.sessionId} (pid=${transport.process.pid}): ${String(attachErr)}, failing closed`,
          )
          try {
            cbSession!.close()
          } catch {
            // best-effort
          }
          throw attachErr
        }
      } else {
        // resume connect 成功但 PID 不可用 → fail-closed
        console.error(
          `[codebuddy] PID not available on resume for session ${opts.sessionId}, cgroup attach impossible, failing closed`,
        )
        try {
          cbSession!.close()
        } catch {
          // best-effort
        }
        throw new Error('cgroup attach failed: CLI process PID not available on resume')
      }
    }

    return new CodeBuddyRuntimeSession({
      sessionId: opts.sessionId,
      cbSession: cbSession!,
      input: opts.input,
      resourceScope: opts.resourceScope,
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
