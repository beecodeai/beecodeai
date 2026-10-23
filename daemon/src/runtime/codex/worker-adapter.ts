import { mkdirSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { Writable } from 'node:stream'
import {
  buildExternalProductInvocation,
  resolveExternalProduct,
  resolveNodeScriptEntry,
} from '../external-product'
import type { IRuntimeSession } from '../interface'
import { interruptDescendantProcesses } from '../worker/process-tree'
import {
  type ResolvedWorkerConfig,
  RuntimeWorkerResumeInvalidError,
} from '../worker/worker-protocol'
import { CodexRuntimeSession } from './CodexRuntimeSession'
import {
  buildCodexArgs,
  buildThreadResumeParams,
  buildThreadStartParams,
  isMissingCodexRolloutError,
  parseCodexConfig,
} from './config'
import { type CodexModelCatalogEntry, getCodexBundledModel } from './model-catalog'
import {
  type CodexServerRequest,
  type CodexServerRequestEvent,
  rejectServerRequest,
} from './server-request'
import { stripCodexProviderEnv } from './shared'

const AUTO_COMPACT_EFFECTIVE_RATIO_PERCENT = 70
const DEFAULT_EXTERNAL_MODEL_CONTEXT_WINDOW = 256_000
const DEFAULT_EFFECTIVE_CONTEXT_WINDOW_PERCENT = 95

/**
 * 原生 app-server 的命令行：argv[0] 是 codex 二进制（不是 node .../codex.js
 * wrapper），后面跟 app-server。用于中断时把 app-server 本体与工具后代区分开。
 */
const NATIVE_APP_SERVER_COMMAND = /^(?:\S*\/)?codex\s+.*\bapp-server\b/u

export async function createCodexWorkerSession(
  workerConfig: ResolvedWorkerConfig,
): Promise<IRuntimeSession> {
  const providerEnv = workerConfig.providerEnv
  if (!providerEnv) throw new Error('Codex Worker start config is missing providerEnv')
  const catalogDir = workerConfig.codexCatalogDir
  if (!catalogDir) throw new Error('Codex Worker start config is missing codexCatalogDir')
  const config = parseCodexConfig(providerEnv)
  const builtin = config.apiKey === ''
  const env = {
    ...stripCodexProviderEnv(workerConfig.runtimeEnv),
    ...(builtin ? {} : { CODEX_API_KEY: config.apiKey }),
  }
  const product = await resolveExternalProduct('codex')
  if (!product)
    throw new Error('Codex is unavailable: codex is not installed or could not be started')
  const launch = await resolveCodexLaunch(product.executable, env)

  let catalogPath: string | undefined
  let modelContextWindow: number | undefined
  let bundledModel: CodexModelCatalogEntry | undefined
  let bundledCatalogLoaded = false
  if (config.model) {
    try {
      bundledModel = await getCodexBundledModel(config.model, launch.executable, launch.args)
      bundledCatalogLoaded = true
    } catch (error) {
      if (config.catalogWindow) {
        throw new Error(
          `CodexRuntime: failed to load bundled catalog for provider ${workerConfig.modelProviderId ?? '(missing)'}, model ${config.model}, requested context window ${config.catalogWindow}`,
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
      catalogPath = generateModelCatalog(
        catalogDir,
        workerConfig.modelProviderId === undefined
          ? undefined
          : String(workerConfig.modelProviderId),
        config.model,
        config.catalogWindow,
      )
    } else {
      const maxContextWindow = positiveInteger(bundledModel.max_context_window)
      if (!maxContextWindow) {
        throw new Error(
          `CodexRuntime: bundled catalog entry ${config.model} has no positive max_context_window`,
        )
      }
      if (config.catalogWindow <= maxContextWindow) {
        modelContextWindow = config.catalogWindow
      } else {
        catalogPath = generateModelCatalog(
          catalogDir,
          workerConfig.modelProviderId === undefined
            ? undefined
            : String(workerConfig.modelProviderId),
          config.model,
          config.catalogWindow,
          bundledModel,
        )
      }
    }
  } else if (config.model && bundledCatalogLoaded && !bundledModel) {
    catalogPath = generateModelCatalog(
      catalogDir,
      workerConfig.modelProviderId === undefined ? undefined : String(workerConfig.modelProviderId),
      config.model,
      DEFAULT_EXTERNAL_MODEL_CONTEXT_WINDOW,
    )
  }

  const args = buildCodexArgs({
    appServerProviderId: 'beecodeai',
    trustedProjectPath: workerConfig.workdir,
    baseUrl: config.baseUrl,
    model: config.model,
    catalogPath,
    modelContextWindow,
    modelAutoCompactTokenLimit: resolveAutoCompactTokenLimit({
      explicitContextWindow: config.catalogWindow,
      bundledModel,
    }),
    useCustomProvider: !builtin,
  })

  const pendingStderr: string[] = []
  let stderrHandler: ((line: string) => void) | undefined
  const stderr = new Writable({
    write(chunk, _encoding, callback): void {
      const text = String(chunk).replace(/\n$/, '')
      for (const line of text.split('\n')) {
        if (!line) continue
        console.error(`[codex:stderr session=${workerConfig.sessionId}] ${line}`)
        if (stderrHandler) stderrHandler(line)
        else pendingStderr.push(line)
      }
      callback()
    },
  })

  const { createClient } = await import('codex-app-server-client')
  const client = await createClient({
    command: launch.executable,
    clientInfo: { name: 'beecodeai-worker', version: '0.1.0' },
    cwd: workerConfig.workdir,
    env,
    args: [...launch.args, ...args],
    capabilities: { experimentalApi: true },
    stderr,
  })

  const pendingServerRequestEvents: CodexServerRequestEvent[] = []
  let serverRequestEventHandler: ((event: CodexServerRequestEvent) => void) | undefined
  const emitServerRequestEvent = (event: CodexServerRequestEvent): void => {
    if (serverRequestEventHandler) serverRequestEventHandler(event)
    else pendingServerRequestEvents.push(event)
  }
  const unsubscribeRequest = client.onRequest((request) => {
    void rejectServerRequest(
      request as unknown as CodexServerRequest,
      emitServerRequestEvent,
    ).catch((error) => {
      console.error(
        `[codex-runtime] session ${workerConfig.sessionId} could not answer app-server request ${request.method}:`,
        error,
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

  let threadId: string
  try {
    if (workerConfig.runtimeSessionId) {
      await client.thread.resume(
        buildThreadResumeParams({
          threadId: workerConfig.runtimeSessionId,
          workdir: workerConfig.workdir,
          model: config.model,
          developerInstructions: workerConfig.systemPrompt,
        }),
      )
      threadId = workerConfig.runtimeSessionId
    } else {
      const result = await client.thread.start(
        buildThreadStartParams({
          workdir: workerConfig.workdir,
          model: config.model,
          developerInstructions: workerConfig.systemPrompt,
        }),
      )
      threadId = result.thread.id
    }
  } catch (error) {
    if (typeof unsubscribe === 'function') unsubscribe()
    if (typeof unsubscribeRequest === 'function') unsubscribeRequest()
    const cleanupErrors: unknown[] = []
    try {
      await client.close()
    } catch (cleanupError) {
      cleanupErrors.push(cleanupError)
    }
    if (cleanupErrors.length > 0) {
      throw new AggregateError([error, ...cleanupErrors], 'Codex Worker startup cleanup failed')
    }
    const reason = workerConfig.runtimeSessionId
      ? classifyResumeInvalid(error, workerConfig.runtimeSessionId)
      : undefined
    if (reason) {
      throw new RuntimeWorkerResumeInvalidError(
        reason,
        `Codex thread ${workerConfig.runtimeSessionId} is ${reason}`,
        error,
      )
    }
    throw error
  }

  return new CodexRuntimeSession({
    sessionId: workerConfig.sessionId,
    client,
    threadId,
    ...(config.model ? { model: config.model } : {}),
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
    interruptDescendants: async () => {
      const { pid, exitCode, signalCode } = client.process
      // app-server 已退出时 pid 可能被系统复用；只有仍存活的子进程才清理，
      // 并校验它仍挂在当前 worker 下。client.process.pid 是 codex.js wrapper，
      // 真正的 app-server 是它 fork 出的原生进程，必须保留；中间 launcher 可被杀。
      if (pid === undefined || exitCode !== null || signalCode !== null) return
      await interruptDescendantProcesses({
        rootPid: pid,
        rootParentPid: process.pid,
        preserveDescendant: (entry) => NATIVE_APP_SERVER_COMMAND.test(entry.command),
      })
    },
  })
}

/**
 * codex's bin is a `#!/usr/bin/env node` script. On POSIX start it with the
 * engine Node explicitly so the task workdir's PATH (.mise.toml project Node)
 * cannot hijack the shebang. Windows keeps the npm .cmd shim via ComSpec.
 */
async function resolveCodexLaunch(
  executable: string,
  env: Readonly<Record<string, string>>,
): Promise<{ executable: string; args: string[] }> {
  if (process.platform !== 'win32') {
    const entry = resolveNodeScriptEntry(executable)
    if (entry) {
      const node = await resolveExternalProduct('node')
      if (!node) throw new Error('Codex 需要 Node.js：无法在部署环境找到 node')
      return { executable: node.executable, args: [entry] }
    }
  }
  return buildExternalProductInvocation(executable, [], env)
}

function classifyResumeInvalid(
  error: unknown,
  threadId: string,
): 'not_found' | 'corrupt' | 'incompatible' | undefined {
  if (isMissingCodexRolloutError(error)) return 'not_found'
  const message = error instanceof Error ? error.message : String(error)
  const escaped = escapeRegExp(threadId)
  if (new RegExp(`(?:thread|rollout)\\s+${escaped}.*corrupt`, 'i').test(message)) return 'corrupt'
  if (new RegExp(`(?:thread|rollout)\\s+${escaped}.*incompatible`, 'i').test(message)) {
    return 'incompatible'
  }
  return undefined
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

function positiveInteger(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isInteger(value) && value > 0 ? value : undefined
}

function effectiveContextWindowPercent(model?: CodexModelCatalogEntry): number {
  const percent = positiveInteger(model?.effectiveContext_window_percent)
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

function generateModelCatalog(
  dir: string,
  modelProviderId: string | undefined,
  model: string,
  contextWindow: number,
  bundledModel?: CodexModelCatalogEntry,
): string {
  if (!modelProviderId) {
    throw new Error('CodexRuntime: modelProviderId is required when configuring a model catalog')
  }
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
            default_reasoning_level: 'high',
            supported_reasoning_levels: [
              { effort: 'none', description: 'Disable Thinking' },
              { effort: 'high', description: 'Enabled Thinking' },
            ],
            shell_type: 'shell_command',
            visibility: 'list',
            supported_in_api: true,
            priority: 0,
            base_instructions:
              'You are a coding assistant. Use tools to read, write, edit files and run commands.',
            supports_reasoning_summaries: true,
            default_reasoning_summary: 'none',
            support_verbosity: false,
            truncation_policy: { mode: 'bytes', limit: 10000 },
            supports_parallel_tool_calls: false,
            supports_image_detail_original: false,
            context_window: contextWindow,
            max_context_window: contextWindow,
            effective_context_window_percent: 95,
            experimental_supported_tools: [],
            input_modalities: ['text', 'image'],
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
