/**
 * ClaudeRuntime — IRuntime 的 Claude SDK 实现
 *
 * createSession() 内部调用 buildAgentSdkOptions 构建 Claude SDK Options，
 * 然后创建 ClaudeRuntimeSession（SDK query() 包装）。
 */

import { getSessionInfo } from '@anthropic-ai/claude-agent-sdk'
import type { RuntimeCapabilities } from '../../resources/interface'
import { buildAgentSdkOptions } from '../../services/agent-options'
import { buildImageReadGuardHooks } from '../../services/image-read-guard'
import { buildReplyReminderStopHooks } from '../../services/reply-reminder'
import type { IRuntime, IRuntimeSession, RuntimeSessionOptions } from '../interface'
import { ClaudeRuntimeSession } from './ClaudeRuntimeSession'

/**
 * Claude 资源管控能力声明。
 *
 * Claude CLI 根进程通过 spawnClaudeCodeProcess 钩子被 attachPid 挂入 session
 * cgroup，其 spawn 的子进程自动继承，故支持 attach-pid 隔离 + cgroup.kill 硬杀 +
 * cgroup 指标读取。实际是否生效由 ResourceGuard 探测决定（Noop 环境自动降级）。
 */
const CLAUDE_CAPABILITIES: RuntimeCapabilities = {
  processIsolation: 'attach-pid',
  hardKill: true,
  resourceStats: true,
}

export class ClaudeRuntime implements IRuntime {
  readonly id = 'claude'
  readonly name = 'Claude Code'
  readonly capabilities = CLAUDE_CAPABILITIES

  async createSession(opts: RuntimeSessionOptions): Promise<IRuntimeSession> {
    // Claude SDK 深度配置由 buildAgentSdkOptions 构建（Claude 专有）
    const options = await buildAgentSdkOptions(
      opts.workdir,
      opts.isResume,
      opts.agentContext,
      { env: opts.providerEnv },
      opts.sessionId,
      opts.agentId,
      opts.taskId,
      {
        PreToolUse: [...buildImageReadGuardHooks(opts.providerEnv)],
        Stop: [...buildReplyReminderStopHooks(opts.taskId, opts.agentId)],
      },
      opts.resourceScope,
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
