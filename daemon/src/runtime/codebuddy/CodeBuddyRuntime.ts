/**
 * CodeBuddyRuntime — IRuntime 的 CodeBuddy V2 Session API 实现
 *
 * createSession() 内部构建 CodeBuddy SessionOptions，
 * 然后创建 CodeBuddyRuntimeSession（V2 Session send/stream 包装）。
 *
 * 对标 ClaudeRuntime 的 buildAgentSdkOptions，但使用 CodeBuddy 的原生 API：
 * - Provider 配置通过 Options.env 传递（Anthropic Messages API 协议）
 * - systemPrompt 通过 { append } 追加到默认 prompt
 * - permissionMode → 'bypassPermissions'
 */

import type { SessionOptions } from '@tencent-ai/agent-sdk'
import { BIN_DIR } from '../../services/exec-utils'
import { buildSystemPrompt } from '../../services/system-prompt'
import type { IRuntime, IRuntimeSession, RuntimeSessionOptions } from '../interface'
import { CodeBuddyRuntimeSession } from './CodeBuddyRuntimeSession'

export class CodeBuddyRuntime implements IRuntime {
  readonly id = 'codebuddy'
  readonly name = 'CodeBuddy'

  async createSession(opts: RuntimeSessionOptions): Promise<IRuntimeSession> {
    // 从 providerEnv 提取配置
    const apiKey = (opts.providerEnv.CODEBUDDY_API_KEY ?? '').trim()
    if (!apiKey) {
      throw new Error('CodeBuddyRuntime: CODEBUDDY_API_KEY is required in provider env')
    }

    const baseUrl = (opts.providerEnv.CODEBUDDY_BASE_URL ?? '').trim() || undefined
    const model = (opts.providerEnv.CODEBUDDY_MODEL ?? '').trim() || undefined

    // 构建 system prompt（如果有 agentContext）
    const systemPrompt = opts.agentContext
      ? { append: buildSystemPrompt(opts.agentContext) }
      : undefined

    // 构建 SessionOptions（对标 buildAgentSdkOptions）
    //
    // 注意：V2 SessionOptions 无 stderr 回调字段（V1 Options 有）。SDK 内部
    // ProcessTransport 会将 CLI stderr 缓冲在 _stderrBuffer 中（最多 4KB），
    // 仅在进程退出时附加到 closeReason。正常运行时 stderr 不实时输出。
    // 运行时错误通过 stream 中的 ErrorMessage（type:'error'）暴露；
    // CLI 启动/崩溃错误只能从进程退出码 + closeReason 诊断。
    // 后续可追踪上游是否给 V2 SessionOptions 加 stderr 回调。
    const sessionOptions: SessionOptions = {
      model,
      cwd: opts.workdir,
      permissionMode: 'bypassPermissions',
      maxTurns: 500,
      sessionId: opts.sessionId,
      systemPrompt,
      env: {
        CODEBUDDY_API_KEY: apiKey,
        ...(baseUrl ? { CODEBUDDY_BASE_URL: baseUrl } : {}),
        PATH: `${BIN_DIR}:${process.env.PATH}`,
        ...(opts.agentId ? { BEECODEAI_AGENT_ID: opts.agentId } : {}),
        ...(opts.taskId ? { BEECODEAI_TASK_ID: opts.taskId } : {}),
      },
      settingSources: ['user', 'project', 'local'],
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
