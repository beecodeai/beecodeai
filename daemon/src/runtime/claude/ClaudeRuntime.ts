/**
 * ClaudeRuntime — IRuntime 的 Claude SDK 实现
 *
 * createSession() 内部调用 buildAgentSdkOptions 构建 Claude SDK Options，
 * 然后创建 ClaudeRuntimeSession（SDK query() 包装）。
 */

import { getSessionInfo } from '@anthropic-ai/claude-agent-sdk'
import { buildAgentSdkOptions } from '../../services/agent-options'
import { buildGitCommandGuardHooks } from '../../services/git-command-guard'
import { buildImageReadGuardHooks } from '../../services/image-read-guard'
import { buildReplyReminderStopHooks } from '../../services/reply-reminder'
import type { IRuntime, IRuntimeSession, RuntimeSessionOptions } from '../interface'
import { ClaudeRuntimeSession } from './ClaudeRuntimeSession'

export class ClaudeRuntime implements IRuntime {
  readonly id = 'claude'
  readonly name = 'Claude Code'

  async createSession(opts: RuntimeSessionOptions): Promise<IRuntimeSession> {
    // Claude SDK 深度配置由 buildAgentSdkOptions 构建（Claude 专有）
    const options = await buildAgentSdkOptions(
      opts.workdir,
      opts.agentContext,
      { env: opts.providerEnv },
      opts.sessionId,
      opts.agentId,
      opts.taskId,
      {
        PreToolUse: [
          ...buildImageReadGuardHooks(opts.providerEnv),
          ...buildGitCommandGuardHooks(opts.taskId),
        ],
        Stop: [...buildReplyReminderStopHooks(opts.taskId, opts.agentId)],
      },
      opts.isResume,
    )

    return new ClaudeRuntimeSession({
      sessionId: opts.sessionId,
      options,
      input: opts.input,
    })
  }

  async canResume(sessionId: string, workdir: string): Promise<boolean> {
    try {
      const existing = await getSessionInfo(sessionId, { dir: workdir })
      return !!existing
    } catch {
      return false
    }
  }
}
