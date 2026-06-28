/**
 * CodexRuntime — IRuntime 的 app-server 实现
 *
 * createSession() 创建 app-server 客户端和 Thread，
 * 然后创建 CodexRuntimeSession（turn.run + 通知流）。
 *
 * 权限：approvalPolicy='never' + sandboxMode='danger-full-access'
 * （对应 Claude 的 bypassPermissions）。
 */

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

    // app-server 通过 codex CLI 子进程通信，auth 经环境变量传递：
    //   CODEX_API_KEY → codex CLI 指定 API key（优先于 ~/.codex/auth.json 的 login 认证）
    //   文档依据：@openai/codex-sdk 源码 `env.CODEX_API_KEY = args.apiKey`
    //   OPENAI_BASE_URL → 自定义 provider 地址（codex config 中 openai_base_url）
    const env: Record<string, string> = {}
    for (const [k, v] of Object.entries(process.env)) {
      if (v !== undefined) env[k] = v
    }
    // CODEX_API_KEY 是 codex CLI 识别 API key 的正确环境变量
    // 当设置时优先于 ~/.codex/auth.json 的 login 认证
    env.CODEX_API_KEY = apiKey
    if (baseUrl) {
      // codex CLI 通过 --config openai_base_url=... 或 OPENAI_BASE_URL env 识别自定义地址
      env.OPENAI_BASE_URL = baseUrl
    }

    // 延迟 import 避免 Claude 路径加载 app-server 依赖
    const { createClient } = await import('codex-app-server-client')

    const client = await createClient({
      clientInfo: { name: 'beecodeai-daemon', version: '0.1.0' },
      cwd: opts.workdir,
      env,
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
      // 新建 thread
      const result = await client.thread.start({
        cwd: opts.workdir,
        approvalPolicy: 'never',
        sandbox: 'danger-full-access',
        experimentalRawEvents: false,
        persistExtendedHistory: true,
        ...(model ? { model } : {}),
      })
      threadId = result.thread.id
    }

    // thread.start()/resume() 同步返回 id → 立即持久化
    if (this.onThreadReady) {
      await this.onThreadReady(threadId)
    }

    return new CodexRuntimeSession({
      sessionId: opts.sessionId,
      client,
      threadId,
      input: opts.input,
      model: model ?? 'codex',
    })
  }

  async canResume(_sessionId: string, _workdir: string): Promise<boolean> {
    // canResume 无 apiKey 上下文，实际判断在 openCodexSession:
    //   session.runtime_session_id 存在 → createSession({extSessionId}) → resume
    return false
  }
}
