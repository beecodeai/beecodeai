/**
 * CodexRuntime — IRuntime 的 app-server 实现
 *
 * createSession() 创建 app-server 客户端和 Thread，
 * 然后创建 CodexRuntimeSession（turn.run + 通知流）。
 *
 * 权限：approvalPolicy='never' + sandboxMode='danger-full-access'
 * （对应 Claude 的 bypassPermissions）。
 */

import { mkdirSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { Writable } from 'node:stream'

import { getBeecodeaiDir } from '../../env-config'
import type { RuntimeCapabilities } from '../../resources/interface'
import { buildRuntimeEnv } from '../../services/runtime-env'
import { buildSystemPrompt } from '../../services/system-prompt'
import type { IRuntime, IRuntimeSession, RuntimeSessionOptions } from '../interface'
import { CodexRuntimeSession } from './CodexRuntimeSession'
import {
  buildCodexArgs,
  buildThreadResumeParams,
  buildThreadStartParams,
  CodexResumeRolloutNotFoundError,
  isMissingCodexRolloutError,
  parseCodexConfig,
} from './config'
import { type CodexModelCatalogEntry, getCodexBundledModel } from './model-catalog'
import { getChildPids } from './process-utils'
import {
  type CodexServerRequest,
  type CodexServerRequestEvent,
  rejectServerRequest,
} from './server-request'

const AUTO_COMPACT_EFFECTIVE_RATIO_PERCENT = 70
const DEFAULT_EXTERNAL_MODEL_CONTEXT_WINDOW = 256_000
const DEFAULT_EFFECTIVE_CONTEXT_WINDOW_PERCENT = 95

function positiveInteger(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isInteger(value) && value > 0 ? value : undefined
}

function effectiveContextWindowPercent(model?: CodexModelCatalogEntry): number {
  const percent = positiveInteger(model?.effective_context_window_percent)
  return percent && percent <= 100 ? percent : DEFAULT_EFFECTIVE_CONTEXT_WINDOW_PERCENT
}

function resolveAutoCompactTokenLimit({
  explicitContextWindow,
  bundledModel,
}: {
  explicitContextWindow?: number
  bundledModel?: CodexModelCatalogEntry
}): number {
  const contextWindow =
    explicitContextWindow ??
    positiveInteger(bundledModel?.context_window) ??
    positiveInteger(bundledModel?.max_context_window) ??
    DEFAULT_EXTERNAL_MODEL_CONTEXT_WINDOW
  return Math.floor(
    (contextWindow *
      effectiveContextWindowPercent(bundledModel) *
      AUTO_COMPACT_EFFECTIVE_RATIO_PERCENT) /
      10_000,
  )
}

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

  async getVersion(): Promise<string | undefined> {
    try {
      const { exec } = await import('node:child_process')
      const { promisify } = await import('node:util')
      const execAsync = promisify(exec)
      const { stdout } = await execAsync('codex --version')
      const match = stdout.match(/(\d+\.\d+\.\d+)/)
      return match?.[1]
    } catch {
      return undefined
    }
  }

  async createSession(opts: RuntimeSessionOptions): Promise<IRuntimeSession> {
    const config = parseCodexConfig(opts.providerEnv)

    // app-server auth 通过环境变量 + CLI args 传递：
    //   CODEX_API_KEY → codex CLI API key（环境变量）
    //   --config openai_base_url → 自定义 provider 地址（CLI flag，codex 不读 OPENAI_BASE_URL env）
    // 使用统一的 env 构建，排除外层身份变量，注入正确身份
    const env = buildRuntimeEnv({
      agentId: opts.agentId,
      taskId: opts.taskId,
      extra: { CODEX_API_KEY: config.apiKey },
    })

    // 构建 app-server 启动参数。
    //
    // 必须通过 --config 注册完整的 model_provider，因为：
    // 1. ~/.codex/config.toml 的 model_providers.<name>.base_url 会覆盖
    //    --config openai_base_url 的值，导致请求发到错误的 upstream
    // 2. Mimo token-plan 的 Responses API 不支持 web_search tool，
    //    必须显式关掉，否则报 "tool type 'web_search' is not supported"
    // Generate a model catalog for unknown provider models, or patch the complete
    // bundled entry when a provider declares a larger context window.
    //
    // Context window priority: explicit OPENAI_MODEL_CONTEXT_WINDOW env >
    // parsed from model name suffix [1m]/[128k].
    let catalogPath: string | undefined
    let modelContextWindow: number | undefined
    let bundledModel: CodexModelCatalogEntry | undefined
    let bundledCatalogLoaded = false
    if (config.model) {
      try {
        bundledModel = await getCodexBundledModel(config.model)
        bundledCatalogLoaded = true
      } catch (error) {
        if (config.catalogWindow) {
          throw new Error(
            `CodexRuntime: failed to load bundled catalog for provider ${opts.modelProviderId ?? '(missing)'}, model ${config.model}, requested context window ${config.catalogWindow}`,
            { cause: error },
          )
        }
        console.warn(
          `CodexRuntime: failed to load bundled catalog for model ${config.model}; using default context window for auto compaction`,
          error,
        )
      }
    }
    if (config.model && config.catalogWindow) {
      if (!bundledModel) {
        catalogPath = generateModelCatalog(opts.modelProviderId, config.model, config.catalogWindow)
      } else {
        const maxContextWindow = bundledModel.max_context_window
        if (
          typeof maxContextWindow !== 'number' ||
          !Number.isInteger(maxContextWindow) ||
          maxContextWindow <= 0
        ) {
          throw new Error(
            `CodexRuntime: bundled catalog entry ${config.model} has no positive max_context_window`,
          )
        }
        if (config.catalogWindow <= maxContextWindow) {
          modelContextWindow = config.catalogWindow
        } else {
          catalogPath = generateModelCatalog(
            opts.modelProviderId,
            config.model,
            config.catalogWindow,
            bundledModel,
          )
        }
      }
    } else if (config.model && bundledCatalogLoaded && !bundledModel) {
      catalogPath = generateModelCatalog(
        opts.modelProviderId,
        config.model,
        DEFAULT_EXTERNAL_MODEL_CONTEXT_WINDOW,
      )
    }
    const modelAutoCompactTokenLimit = resolveAutoCompactTokenLimit({
      explicitContextWindow: config.catalogWindow,
      bundledModel,
    })
    const args = buildCodexArgs({
      appServerProviderId: 'beecodeai',
      baseUrl: config.baseUrl,
      model: config.model,
      catalogPath,
      modelContextWindow,
      modelAutoCompactTokenLimit,
    })

    // 延迟 import 避免 Claude 路径加载 app-server 依赖
    const { createClient } = await import('codex-app-server-client')

    // Keep app-server stderr in daemon logs and this session's raw message
    // stream. Buffer it until CodexRuntimeSession installs the output handler.
    const sessionLabel = opts.sessionId ?? 'unknown'
    const pendingStderr: string[] = []
    let stderrHandler: ((line: string) => void) | undefined
    const stderr = new Writable({
      write(
        chunk: Buffer | string,
        _encoding: string,
        callback: (error?: Error | null) => void,
      ): void {
        const text = String(chunk).replace(/\n$/, '')
        for (const line of text.split('\n')) {
          if (!line) continue
          console.error(`[codex:stderr session=${sessionLabel}] ${line}`)
          if (stderrHandler) stderrHandler(line)
          else pendingStderr.push(line)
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

    // Subscribe before thread.start/resume: app-server events may arrive before
    // the Session installs its sole writer. Buffer them without delaying replies.
    const pendingServerRequestEvents: CodexServerRequestEvent[] = []
    let serverRequestEventHandler: ((event: CodexServerRequestEvent) => void) | undefined
    const emitServerRequestEvent = (event: CodexServerRequestEvent) => {
      if (serverRequestEventHandler) serverRequestEventHandler(event)
      else pendingServerRequestEvents.push(event)
    }
    const unsubscribeRequest = client.onRequest((request) => {
      void rejectServerRequest(
        request as unknown as CodexServerRequest,
        emitServerRequestEvent,
      ).catch((err) => {
        console.error(
          `[codex-runtime] session ${sessionLabel} could not answer app-server request ${request.method}:`,
          err,
        )
      })
    })

    const pendingNotifications: Array<{ method?: string; params?: unknown }> = []
    let notificationHandler:
      | ((notification: { method?: string; params?: unknown }) => void)
      | undefined
    const unsubscribe = client.onNotification((notification) => {
      if (notificationHandler) notificationHandler(notification)
      else pendingNotifications.push(notification)
    }) as unknown as (() => void) | undefined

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

    let threadId: string

    try {
      if (opts.runtimeSessionId) {
        await client.thread.resume(
          buildThreadResumeParams({
            threadId: opts.runtimeSessionId,
            workdir: opts.workdir,
            model: config.model,
          }),
        )
        threadId = opts.runtimeSessionId
      } else {
        const developerInstructions = opts.agentContext
          ? buildSystemPrompt(opts.agentContext)
          : undefined
        const result = await client.thread.start(
          buildThreadStartParams({
            workdir: opts.workdir,
            model: config.model,
            developerInstructions,
          }),
        )
        threadId = result.thread.id
      }
    } catch (err) {
      if (typeof unsubscribe === 'function') unsubscribe()
      if (typeof unsubscribeRequest === 'function') unsubscribeRequest()
      await Promise.resolve(client.close()).catch(() => {
        /* best-effort */
      })
      if (opts.runtimeSessionId && isMissingCodexRolloutError(err)) {
        throw new CodexResumeRolloutNotFoundError(opts.runtimeSessionId, { cause: err })
      }
      throw err
    }

    // 提取 reasoning effort 等配置覆写
    return new CodexRuntimeSession({
      sessionId: opts.sessionId,
      client,
      threadId,
      model: config.model ?? 'codex',
      effort: config.effort,
      pendingNotifications,
      pendingServerRequestEvents,
      installNotificationHandler: (handler) => {
        notificationHandler = handler
      },
      installServerRequestEventHandler: (handler) => {
        serverRequestEventHandler = handler
      },
      pendingStderr,
      installStderrHandler: (handler) => {
        stderrHandler = handler
      },
    })
  }

  /**
   * 检查 session 是否可在 Codex app-server 端恢复。
   *
   * 查 DB 取 runtime_session_id（= Codex threadId）→ 通过 app-server SDK
   * thread.read 验证 thread 是否真实存在。daemon 重启后 app-server 数据持久化
   * 于磁盘，thread 仍存在 → 返回 true。
   */
  async canResume(runtimeSessionId: string, _workdir: string): Promise<boolean> {
    if (!runtimeSessionId) return false
    try {
      const { createClient } = await import('codex-app-server-client')
      const client = await createClient({
        clientInfo: { name: 'beecodeai-daemon', version: '0.1.0' },
      })
      try {
        await client.thread.read({ threadId: runtimeSessionId, includeTurns: false })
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
 * Generate a single-model catalog and return its absolute path. Unknown models
 * use BeeCodeAI's existing minimal metadata. Built-in models retain their full
 * bundled entry while overriding only their configured capacity fields.
 *
 * The file is regenerated for every session and atomically replaced at a path
 * keyed by Model Provider ID, so different providers cannot overwrite each
 * other's metadata.
 */
function generateModelCatalog(
  modelProviderId: string | undefined,
  model: string,
  contextWindow: number,
  bundledModel?: CodexModelCatalogEntry,
): string {
  if (!modelProviderId) {
    throw new Error('CodexRuntime: modelProviderId is required when configuring a model catalog')
  }
  const dir = join(getBeecodeaiDir(), 'codex-catalogs')
  mkdirSync(dir, { recursive: true })

  const catalog = {
    models: bundledModel
      ? [
          {
            ...structuredClone(bundledModel),
            context_window: contextWindow,
            max_context_window: contextWindow,
          },
        ]
      : [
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

  const providerKey = Buffer.from(modelProviderId, 'utf8').toString('base64url')
  const path = join(dir, `provider-${providerKey}.json`)
  const tempPath = `${path}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`
  writeFileSync(tempPath, JSON.stringify(catalog))
  renameSync(tempPath, path)
  return path
}
