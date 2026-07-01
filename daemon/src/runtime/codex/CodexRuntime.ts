/**
 * CodexRuntime — IRuntime 的 app-server 实现
 *
 * createSession() 创建 app-server 客户端和 Thread，
 * 然后创建 CodexRuntimeSession（turn.run + 通知流）。
 *
 * 权限：approvalPolicy='never' + sandboxMode='danger-full-access'
 * （对应 Claude 的 bypassPermissions）。
 */

import { Writable } from 'node:stream'

import { BIN_DIR } from '../../services/exec-utils'
import { buildSystemPrompt } from '../../services/system-prompt'
import type { IRuntime, IRuntimeSession, RuntimeSessionOptions } from '../interface'
import { CodexRuntimeSession } from './CodexRuntimeSession'

export class CodexRuntime implements IRuntime {
  readonly id = 'codex'
  readonly name = 'Codex'

  /**
   * @param onThreadReady — thread.start() 返回 threadId 后的回调（持久化 runtime_session_id）。
   *   由 session-lifecycle 在构造时注入。
   */
  constructor(private readonly onThreadReady?: (threadId: string) => Promise<void>) {}

  async createSession(opts: RuntimeSessionOptions): Promise<IRuntimeSession> {
    const apiKey = opts.providerEnv.OPENAI_API_KEY
    if (!apiKey) {
      throw new Error('CodexRuntime: OPENAI_API_KEY is required in provider env')
    }

    const baseUrl = opts.providerEnv.OPENAI_BASE_URL || undefined
    const model = opts.providerEnv.OPENAI_MODEL || undefined

    // app-server auth 通过环境变量 + CLI args 传递：
    //   CODEX_API_KEY → codex CLI API key（环境变量）
    //   --config openai_base_url → 自定义 provider 地址（CLI flag，codex 不读 OPENAI_BASE_URL env）
    const env: Record<string, string> = Object.fromEntries(
      Object.entries(process.env).filter(
        (entry): entry is [string, string] => entry[1] !== undefined,
      ),
    )
    env.CODEX_API_KEY = apiKey
    // 注入 agentId，让 agent 内部的 beecodeai CLI 能识别调用者身份
    if (opts.agentId) {
      env.BEECODEAI_AGENT_ID = opts.agentId
    }
    // 注入 taskId，让 agent 内部的 beecodeai CLI 能解析 author_task_id
    if (opts.taskId) {
      env.BEECODEAI_TASK_ID = opts.taskId
    }
    // 确保 PATH 包含 beecodeai 的 bin 目录（与 Claude agent-options.ts 对齐）
    env.PATH = `${BIN_DIR}:${env.PATH ?? ''}`

    // 构建 app-server 启动参数
    const args = ['app-server', '--listen', 'stdio://']
    if (baseUrl) {
      // codex 通过 --config 识别自定义 openai_base_url，
      // 不读 OPENAI_BASE_URL 环境变量
      args.push('--config', `openai_base_url="${baseUrl}"`)
    }

    // 延迟 import 避免 Claude 路径加载 app-server 依赖
    const { createClient } = await import('codex-app-server-client')

    // stderr hook：把 codex CLI 子进程 stderr 流到 daemon 日志（与 Claude agent-options.ts 对齐）
    const sessionLabel = opts.sessionId ?? 'unknown'
    const stderr = new Writable({
      write(
        chunk: Buffer | string,
        _encoding: string,
        callback: (error?: Error | null) => void,
      ): void {
        const text = String(chunk).replace(/\n$/, '')
        for (const line of text.split('\n')) {
          if (line) console.error(`[codex:stderr session=${sessionLabel}] ${line}`)
        }
        callback()
      },
    })

    const client = await createClient({
      clientInfo: { name: 'beecodeai-daemon', version: '0.1.0' },
      cwd: opts.workdir,
      env,
      args,
      capabilities: { experimentalApi: true },
      stderr,
    })

    let threadId: string

    if (opts.extSessionId) {
      // Reopen: 恢复已有 thread
      await client.thread.resume({
        threadId: opts.extSessionId,
        persistExtendedHistory: true,
      })
      threadId = opts.extSessionId
    } else {
      // 构建系统提示词（如果有 agentContext）
      const baseInstructions = opts.agentContext ? buildSystemPrompt(opts.agentContext) : undefined

      // 新建 thread
      const result = await client.thread.start({
        cwd: opts.workdir,
        approvalPolicy: 'never',
        sandbox: 'danger-full-access',
        experimentalRawEvents: false,
        persistExtendedHistory: true,
        ...(model ? { model } : {}),
        ...(baseInstructions ? { baseInstructions } : {}),
      })
      threadId = result.thread.id
    }

    // thread.start()/resume() 同步返回 id → 立即持久化
    if (this.onThreadReady) {
      await this.onThreadReady(threadId)
    }

    // 提取 reasoning effort 等配置覆写
    const extraConfig = extractConfigOverrides(opts.providerEnv)

    return new CodexRuntimeSession({
      sessionId: opts.sessionId,
      client,
      threadId,
      input: opts.input,
      model: model ?? 'codex',
      effort: extraConfig.effort,
    })
  }

  async canResume(_sessionId: string, _workdir: string): Promise<boolean> {
    // canResume 无 apiKey 上下文，实际判断在 openCodexSession:
    //   session.runtime_session_id 存在 → createSession({extSessionId}) → resume
    return false
  }
}

/**
 * 从 providerEnv 中提取 Codex config 覆写。
 *
 * 支持的 key：
 *   OPENAI_MODEL_REASONING_EFFORT → effort
 *   OPENAI_WEB_SEARCH → web_search
 */
function extractConfigOverrides(env: Record<string, string>): {
  effort?: string
} {
  const config: { effort?: string } = {}

  if (env.OPENAI_MODEL_REASONING_EFFORT) {
    config.effort = env.OPENAI_MODEL_REASONING_EFFORT
  }

  return config
}
