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
    // Normalize model name and extract context window from suffix.
    // Anthropic endpoints accept suffixes like [1m] / [128k] in the model name;
    // OpenAI-compatible endpoints reject them. Parse the suffix and use it as
    // the default catalog context_window so the model gets the right window size
    // without the provider having to set OPENAI_MODEL_CONTEXT_WINDOW separately.
    const parsed = parseOpenAIModel(opts.providerEnv.OPENAI_MODEL)
    const model = parsed?.model || undefined
    const parsedContextWindow = parsed?.contextWindow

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
    // 注入 taskId，让 agent 内部的 beecodeai CLI 能获取当前 Task 上下文
    env.BEECODEAI_TASK_ID = opts.taskId
    // 确保 PATH 包含 beecodeai 的 bin 目录（与 Claude agent-options.ts 对齐）
    env.PATH = `${BIN_DIR}:${env.PATH ?? ''}`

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
    // that aren't in Codex's built-in registry. --config model_* fields don't
    // register the model — only a catalog file does (verified by experiment).
    //
    // Context window priority: explicit env > parsed from model suffix [1m]/[128k]
    const modelReasoningEffort = opts.providerEnv.OPENAI_MODEL_REASONING_EFFORT
    const explicitWindow = opts.providerEnv.OPENAI_MODEL_CONTEXT_WINDOW
    const catalogWindow = explicitWindow ? Number(explicitWindow) : parsedContextWindow
    if (model && catalogWindow) {
      const catalogPath = generateModelCatalog(model, {
        contextWindow: catalogWindow,
        hasReasoning: !!modelReasoningEffort,
      })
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
 * Suffix-to-bytes multiplier mapping for context-length suffixes.
 * `[1m]` = 1,048,576 bytes, `[128k]` = 131,072 bytes, etc.
 */
const SUFFIX_MULTIPLIERS: Record<string, number> = { k: 1024, m: 1024 * 1024 }

/**
 * Parse an Anthropic-style model name with optional context-length suffix.
 * Returns the clean model name and the context window size in bytes.
 *
 * Examples:
 *   "mimo-v2.5-pro[1m]"     → { model: "mimo-v2.5-pro",     contextWindow: 1048576 }
 *   "deepseek-v4-pro[128k]" → { model: "deepseek-v4-pro",   contextWindow: 131072  }
 *   "gpt-5.5"               → { model: "gpt-5.5",           contextWindow: undefined }
 */
const MODEL_SUFFIX_RE = /\[([\d.]+)([km])\]$/i

function parseOpenAIModel(
  raw: string | undefined,
): { model: string; contextWindow: number | undefined } | undefined {
  if (!raw) return undefined
  const match = raw.match(MODEL_SUFFIX_RE)
  if (!match) return { model: raw, contextWindow: undefined }
  const value = Number.parseFloat(match[1]!)
  const unit = match[2]!.toLowerCase()
  const multiplier = SUFFIX_MULTIPLIERS[unit]
  if (!multiplier || Number.isNaN(value)) return { model: raw, contextWindow: undefined }
  return {
    model: raw.slice(0, match.index).trim(),
    contextWindow: Math.round(value * multiplier),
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
function generateModelCatalog(
  model: string,
  opts: { contextWindow: number; hasReasoning: boolean },
): string {
  const dir = join(getBeecodeaiDir(), 'codex-catalogs')
  mkdirSync(dir, { recursive: true })

  const catalog = {
    models: [
      {
        slug: model,
        display_name: model,
        description: `${model} (beecodeai)`,
        default_reasoning_level: opts.hasReasoning ? 'high' : 'none',
        supported_reasoning_levels: [
          { effort: 'none', description: 'Disable Thinking' },
          ...(opts.hasReasoning
            ? [{ effort: 'high' as const, description: 'Enabled Thinking' }]
            : []),
        ],
        shell_type: 'shell_command' as const,
        visibility: 'list' as const,
        supported_in_api: true,
        priority: 0,
        base_instructions:
          'You are a coding assistant. Use tools to read, write, edit files and run commands.',
        supports_reasoning_summaries: opts.hasReasoning,
        default_reasoning_summary: 'none' as const,
        support_verbosity: false,
        truncation_policy: { mode: 'bytes' as const, limit: 10000 },
        supports_parallel_tool_calls: false,
        supports_image_detail_original: false,
        context_window: opts.contextWindow,
        max_context_window: opts.contextWindow,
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
  const config: { effort?: string } = {}

  if (env.OPENAI_MODEL_REASONING_EFFORT) {
    config.effort = env.OPENAI_MODEL_REASONING_EFFORT
  }

  return config
}
