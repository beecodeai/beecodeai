/**
 * ClaudeRuntime — IRuntime 的 Claude SDK 实现
 *
 * createSession() 内部调用本地 options.ts 构建 Claude SDK Options，
 * 然后创建 ClaudeRuntimeSession（SDK query() 包装）。
 */

import { getSessionInfo } from '@anthropic-ai/claude-agent-sdk'
import type { RuntimeCapabilities } from '../../resources/interface'
import { buildImageReadGuardHooks } from '../../services/image-read-guard'
import type { IRuntime, IRuntimeSession, RuntimeSessionOptions } from '../interface'
import { ClaudeRuntimeSession } from './ClaudeRuntimeSession'
import { buildAgentSdkOptions } from './options'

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

function assertCompleteProtocolConfig(env: Record<string, string>): void {
  const protocols = [
    ['ANTHROPIC_BASE_URL', 'ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_MODEL'],
    ['OPENAI_BASE_URL', 'OPENAI_API_KEY', 'OPENAI_MODEL'],
  ] as const
  for (const keys of protocols) {
    const values = keys.map((key) => env[key])
    if (!values.some(Boolean)) continue
    const missingKey = keys.find((key) => !env[key]?.trim())
    if (missingKey) throw new Error(`${missingKey} is required for configured provider`)
  }
}

export class ClaudeRuntime implements IRuntime {
  readonly id = 'claude'
  readonly name = 'Claude Code'
  readonly capabilities = CLAUDE_CAPABILITIES

  async getVersion(): Promise<string | undefined> {
    try {
      const { exec } = await import('node:child_process')
      const { promisify } = await import('node:util')
      const execAsync = promisify(exec)
      const { stdout } = await execAsync('claude --version')
      const match = stdout.match(/(\d+\.\d+\.\d+)/)
      return match?.[1]
    } catch {
      return undefined
    }
  }

  async createSession(opts: RuntimeSessionOptions): Promise<IRuntimeSession> {
    assertCompleteProtocolConfig(opts.providerEnv)
    const runtimeSessionId = opts.runtimeSessionId ?? opts.sessionId
    // Claude SDK 深度配置由 buildAgentSdkOptions 构建（Claude 专有）
    const options = await buildAgentSdkOptions(
      opts.workdir,
      opts.isResume,
      opts.agentContext,
      { env: opts.providerEnv },
      runtimeSessionId,
      opts.agentId,
      opts.taskId,
      {
        PreToolUse: [...buildImageReadGuardHooks(opts.providerEnv)],
      },
      opts.resourceScope,
    )

    return new ClaudeRuntimeSession({
      sessionId: opts.sessionId,
      runtimeSessionId,
      options,
    })
  }

  async canResume(runtimeSessionId: string, workdir: string): Promise<boolean> {
    try {
      const existing = await getSessionInfo(runtimeSessionId, { dir: workdir })
      return !!existing
    } catch {
      return false
    }
  }
}
