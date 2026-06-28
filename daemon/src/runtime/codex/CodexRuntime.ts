/**
 * CodexRuntime — IRuntime 的 Codex SDK 实现
 *
 * createSession() 创建 Codex 客户端和 Thread，
 * 然后创建 CodexRuntimeSession（拉-驱-拉 适配循环）。
 *
 * 权限：approvalPolicy='never' + sandboxMode='danger-full-access'
 * （对应 Claude 的 bypassPermissions）。
 */

import { Codex, type CodexOptions } from '@openai/codex-sdk'
import type { IRuntime, IRuntimeSession, RuntimeSessionOptions } from '../interface'
import { CodexRuntimeSession } from './CodexRuntimeSession'

export class CodexRuntime implements IRuntime {
  readonly id = 'codex'
  readonly name = 'Codex'

  /**
   * @param onThreadReady — 首次 turn 完成、thread.id 可用时的回调（持久化 runtime_session_id）。
   *   由 session-lifecycle 在构造时注入，不在 IRuntime 接口中。
   */
  constructor(private readonly onThreadReady?: (threadId: string) => Promise<void>) {}

  async createSession(opts: RuntimeSessionOptions): Promise<IRuntimeSession> {
    const apiKey = opts.providerEnv.OPENAI_API_KEY
    if (!apiKey) {
      throw new Error('CodexRuntime: OPENAI_API_KEY is required in provider env')
    }

    const baseUrl = opts.providerEnv.OPENAI_BASE_URL || undefined
    const model = opts.providerEnv.OPENAI_MODEL || undefined

    const codexOptions: CodexOptions = {
      apiKey,
      ...(baseUrl ? { baseUrl } : {}),
    }

    // 透传额外 config（如 model_reasoning_effort 等）
    const extraConfig = extractConfigOverrides(opts.providerEnv)
    if (extraConfig) {
      codexOptions.config = extraConfig
    }

    const codex = new Codex(codexOptions)

    const thread = codex.startThread({
      workingDirectory: opts.workdir,
      approvalPolicy: 'never',
      sandboxMode: 'danger-full-access',
      skipGitRepoCheck: true,
      ...(model ? { model } : {}),
    })

    return new CodexRuntimeSession({
      sessionId: opts.sessionId,
      thread,
      input: opts.input,
      model: model ?? 'codex',
      onThreadReady: this.onThreadReady,
    })
  }

  async canResume(sessionId: string, _workdir: string): Promise<boolean> {
    // Codex threads 持久化在 ~/.codex/sessions
    // resumeThread 会抛错如果 thread 不存在
    try {
      // 需要 apiKey 才能创建 Codex 客户端
      // canResume 是可选方法，Phase 1 暂不实现完整恢复逻辑
      return false
    } catch {
      return false
    }
  }
}

/**
 * 从 providerEnv 中提取 Codex config 覆写。
 *
 * 支持的 key：
 *   OPENAI_MODEL_REASONING_EFFORT → model_reasoning_effort
 *   OPENAI_WEB_SEARCH → web_search
 */
function extractConfigOverrides(
  env: Record<string, string>,
): Record<string, string | number | boolean> | undefined {
  const config: Record<string, string | number | boolean> = {}

  if (env.OPENAI_MODEL_REASONING_EFFORT) {
    config.model_reasoning_effort = env.OPENAI_MODEL_REASONING_EFFORT
  }
  if (env.OPENAI_WEB_SEARCH) {
    config.web_search = env.OPENAI_WEB_SEARCH
  }

  return Object.keys(config).length > 0 ? config : undefined
}
