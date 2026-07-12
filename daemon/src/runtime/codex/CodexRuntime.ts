/**
 * CodexRuntime — IRuntime 的 app-server 实现
 *
 * createSession() 创建 app-server 客户端和 Thread，
 * 然后创建 CodexRuntimeSession（turn.run + 通知流）。
 *
 * 权限：approvalPolicy='never' + sandboxMode='danger-full-access'
 * （对应 Claude 的 bypassPermissions）。
 */

import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { Writable } from 'node:stream'

import { getBeecodeaiDir } from '../../env-config'
import type { RuntimeCapabilities } from '../../resources/interface'
import { parseModelWithContextWindow } from '../../services/model-utils'
import { buildBeecodeaiContextEnv, prependBinDir } from '../../services/session-path'
import { buildSystemPrompt } from '../../services/system-prompt'
import type { IRuntime, IRuntimeSession, RuntimeSessionOptions } from '../interface'
import { CodexRuntimeSession } from './CodexRuntimeSession'
import { getChildPids } from './process-utils'

export class CodexRuntime implements IRuntime {
  readonly id = 'codex'
  readonly name = 'Codex'
  // P2c: app-server 进程（wrapper + binary）通过 getChildPids + client.process.pid
  // attach 到 session cgroup；SDK 不支持 custom spawn，只暴露 PID → attach-pid（非 native）。
  readonly capabilities: RuntimeCapabilities = {
    processIsolation: 'attach-pid',
    hardKill: true,
    resourceStats: true,
  }

  async createSession(opts: RuntimeSessionOptions): Promise<IRuntimeSession> {
    // trim 首尾空格（运行时读取层防御，修复已存脏数据如 baseURL 尾空格导致请求 URL 非法）
    const apiKey = (opts.providerEnv.OPENAI_API_KEY ?? '').trim()
    if (!apiKey) {
      throw new Error('CodexRuntime: OPENAI_API_KEY is required in provider env')
    }

    const baseUrl = (opts.providerEnv.OPENAI_BASE_URL ?? '').trim() || undefined
    // Normalize model name and extract context window from suffix.
    // Anthropic endpoints accept suffixes like [1m] / [128k] in the model name;
    // OpenAI-compatible endpoints reject them. Parse the suffix and use it as
    // the default catalog context_window so the model gets the right window size
    // without the provider having to set OPENAI_MODEL_CONTEXT_WINDOW separately.
    const parsed = parseModelWithContextWindow(opts.providerEnv.OPENAI_MODEL)
    const model = parsed?.clean || undefined
    const parsedContextWindow = parsed?.contextWindow

    // app-server auth 通过环境变量 + CLI args 传递：
    //   CODEX_API_KEY → codex CLI API key（环境变量）
    //   --config openai_base_url → 自定义 provider 地址（CLI flag，codex 不读 OPENAI_BASE_URL env）
    // 排除外层 agent 的身份环境变量，避免身份串扰
    const { BEECODEAI_AGENT_ID: _, BEECODEAI_TASK_ID: __, ...envWithoutIdentity } = process.env
    const env: Record<string, string> = Object.fromEntries(
      Object.entries(envWithoutIdentity).filter(
        (entry): entry is [string, string] => entry[1] !== undefined,
      ),
    )
    env.CODEX_API_KEY = apiKey
    // 注入 beecodeai 上下文 env
    Object.assign(env, buildBeecodeaiContextEnv({ agentId: opts.agentId, taskId: opts.taskId }))
    // 确保 PATH 包含 beecodeai 的 bin 目录（与 Claude agent-options.ts 对齐）
    env.PATH = prependBinDir(env.PATH)

    // 构建 app-server 启动参数。
    //
    // 必须通过 --config 注册完整的 model_provider，因为：
    // 1. ~/.codex/config.toml 的 model_providers.<name>.base_url 会覆盖
    //    --config openai_base_url 的值，导致请求发到错误的 upstream
    // 2. Mimo token-plan 的 Responses API 不支持 web_search tool，
    //    必须显式关掉，否则报 "tool type 'web_search' is not supported"
    const providerId = 'beecodeai'
    const args = [
      'app-server',
      '--listen',
      'stdio://',
      '--config',
      `model_providers.${providerId}.name="beecodeai"`,
      '--config',
      `model_providers.${providerId}.requires_openai_auth=true`,
      '--config',
      `model_providers.${providerId}.env_key="CODEX_API_KEY"`,
      '--config',
      `model_provider="${providerId}"`,
      '--config',
      `web_search="disabled"`,
    ]
    if (baseUrl) {
      args.push('--config', `model_providers.${providerId}.base_url="${baseUrl}"`)
      args.push('--config', `model_providers.${providerId}.wire_api="responses"`)
    }
    if (model) {
      args.push('--config', `model="${model}"`)
    }
    // Generate a model-catalogs.json for non-OpenAI models (Mimo, DeepSeek, etc.)
    // that aren't in Codex's built-in registry.
    //
    // Context window priority: explicit OPENAI_MODEL_CONTEXT_WINDOW env >
    // parsed from model name suffix [1m]/[128k].
    const explicitWindow = opts.providerEnv.OPENAI_MODEL_CONTEXT_WINDOW
    const catalogWindow = explicitWindow ? Number(explicitWindow) : parsedContextWindow
    if (model && catalogWindow) {
      const catalogPath = generateModelCatalog(model, catalogWindow)
      args.push('--config', `model_catalog_json="${catalogPath}"`)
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

    // P2c: 把 app-server 进程及其子进程 attach 到 session cgroup。
    //
    // Codex CLI 有两层：Node.js wrapper (MainThread) → Rust binary (codex app-server)。
    // createClient 返回 client.process.pid = wrapper PID，但真正的 app-server 是
    // wrapper fork 出的 Rust binary。binary 在 createClient() 返回前已 fork，
    // 初始在 daemon cgroup。若不单独 attach binary，它会永久停在 daemon cgroup：
    // cgroup v2 子进程只会在 fork 时继承父进程 cgroup，wrapper 之后被 attachPid
    // 迁移到的 session cgroup 不会牵连已 fork 的 binary。
    //
    // 解法：先 attach binary（真正吃资源的主进程），再 attach wrapper。
    // wrapper 被 attach 后，后续 fork 的工具子进程（bash/grep/python 等）会自动
    // 继承 session cgroup。
    //
    // 时机：createClient 已完成 spawn + initialize（RPC 握手依赖 binary
    // 已运行），所以 binary PID 此刻必然可用。
    const rootPid = client.process.pid
    if (rootPid != null) {
      try {
        // 先 attach binary（wrapper 的子进程），再 attach wrapper
        const childPids = getChildPids(rootPid)
        for (const pid of childPids) {
          await opts.resourceScope?.attachPid(pid)
        }
        await opts.resourceScope?.attachPid(rootPid)
      } catch (err) {
        // fail-closed：attach 失败不能让 app-server 逃逸资源管控，关闭 client 并抛原错。
        await client.close().catch(() => {
          /* best-effort */
        })
        throw err
      }
    }

    // Subscribe to ALL server notifications for observability.
    // TurnStreamCollector (upstream SDK) only subscribes to 5 turn-stream events
    // (turn/started, item/started, item/agentMessage/delta, item/completed,
    // turn/completed). Everything else — errors, reasoning deltas, command output,
    // hooks, config warnings, deprecation notices — is silently dropped by the SDK.
    //
    // We catch them here so they're visible in daemon logs, which is critical for
    // debugging API errors, reasoning issues, and model compatibility problems.
    client.onNotification((notification) => {
      const method = (notification as { method?: string }).method ?? 'unknown'
      const params = (notification as { params?: unknown }).params

      // These 5 are already handled by TurnStreamCollector → our eventQueue →
      // CodexRuntimeSession event loop. Logging them here would be noise.
      const handledByTurnStream = new Set([
        'turn/started',
        'item/started',
        'item/agentMessage/delta',
        'item/completed',
        'turn/completed',
      ])
      if (handledByTurnStream.has(method)) return

      // Log all other events so nothing is silently swallowed
      console.error(
        `[codex-runtime] session ${sessionLabel} notification method=${method}`,
        JSON.stringify(params),
      )
    })

    let threadId: string

    if (opts.extSessionId) {
      // Reopen: 恢复已有 thread，传 model 覆盖旧 thread 缓存的模型名
      await client.thread.resume({
        threadId: opts.extSessionId,
        persistExtendedHistory: true,
        ...(model ? { model } : {}),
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

    // 提取 reasoning effort 等配置覆写
    const extraConfig = extractConfigOverrides(opts.providerEnv)

    return new CodexRuntimeSession({
      sessionId: opts.sessionId,
      client,
      threadId,
      model: model ?? 'codex',
      effort: extraConfig.effort,
    })
  }

  /**
   * 检查 session 是否可在 Codex app-server 端恢复。
   *
   * 查 DB 取 runtime_session_id（= Codex threadId）→ 通过 app-server SDK
   * thread.read 验证 thread 是否真实存在。daemon 重启后 app-server 数据持久化
   * 于磁盘，thread 仍存在 → 返回 true。
   */
  async canResume(daemonSessionId: string, _workdir: string): Promise<boolean> {
    try {
      const { getDatabase } = await import('../../db/database')
      const { getSession } = await import('../../db/sessions')
      const db = getDatabase()
      const extSessionId = getSession(db, daemonSessionId)?.runtime_session_id
      if (!extSessionId) return false

      const { createClient } = await import('codex-app-server-client')
      const client = await createClient({
        clientInfo: { name: 'beecodeai-daemon', version: '0.1.0' },
      })
      try {
        await client.thread.read({ threadId: extSessionId, includeTurns: false })
        return true
      } catch {
        return false
      } finally {
        await client.close()
      }
    } catch {
      return false
    }
  }
}

/**
 * Generate a minimal model-catalogs.json for a non-OpenAI model and return its
 * absolute path. Codex's built-in registry only covers OpenAI models — without
 * a catalog file, the app-server emits "Model metadata for X not found" and
 * falls back to a 258k context window.
 *
 * The file is cached in the beecodeai data directory keyed by model slug so
 * concurrent sessions for the same model reuse it.
 */
function generateModelCatalog(model: string, contextWindow: number): string {
  const dir = join(getBeecodeaiDir(), 'codex-catalogs')
  mkdirSync(dir, { recursive: true })

  const catalog = {
    models: [
      {
        slug: model,
        display_name: model,
        description: `${model} (beecodeai)`,
        default_reasoning_level: 'high' as const,
        supported_reasoning_levels: [
          { effort: 'none' as const, description: 'Disable Thinking' },
          { effort: 'high' as const, description: 'Enabled Thinking' },
        ],
        shell_type: 'shell_command' as const,
        visibility: 'list' as const,
        supported_in_api: true,
        priority: 0,
        base_instructions:
          'You are a coding assistant. Use tools to read, write, edit files and run commands.',
        supports_reasoning_summaries: true,
        default_reasoning_summary: 'none' as const,
        support_verbosity: false,
        truncation_policy: { mode: 'bytes' as const, limit: 10000 },
        supports_parallel_tool_calls: false,
        supports_image_detail_original: false,
        context_window: contextWindow,
        max_context_window: contextWindow,
        effective_context_window_percent: 95,
        experimental_supported_tools: [],
        input_modalities: ['text'],
        supports_search_tool: false,
      },
    ],
  }

  const path = join(dir, `${model.replace(/[^a-zA-Z0-9._-]/g, '_')}.json`)
  writeFileSync(path, JSON.stringify(catalog))
  return path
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
  // Default to 'high' for all non-OpenAI models (Mimo, DeepSeek);
  // override via OPENAI_MODEL_REASONING_EFFORT if needed.
  return { effort: env.OPENAI_MODEL_REASONING_EFFORT || 'medium' }
}
