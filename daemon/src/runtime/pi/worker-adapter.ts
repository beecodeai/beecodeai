import { mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { v7 } from 'uuid'
import { ensurePiShellPath } from '../../services/git-dependency'
import { resolveNodeScriptEntry, resolveSessionStartupProduct } from '../external-product'
import { stripRuntimeProviderEnv } from '../provider-env'
import { extractSemver } from '../version-utils'
import {
  type ResolvedWorkerConfig,
  RuntimeWorkerResumeInvalidError,
  type RuntimeWorkerResumeInvalidReason,
} from '../worker/worker-protocol'
import { materializePiBashBackgroundExtension } from './bash-background-extension'
import {
  PI_BASH_BACKGROUND_MIN_VERSION,
  supportsPiBashBackground,
  supportsPiCodemode,
} from './compatibility'
import type { PiEvent } from './converter'
import { isBailianOmniChat, preparePiMediaExtension } from './media-extension'
import { PiRuntimeSession } from './PiRuntimeSession'
import { PiRpcClient } from './rpc-client'

export type PiResumeInvalidReason = RuntimeWorkerResumeInvalidReason
export { RuntimeWorkerResumeInvalidError as PiResumeInvalidError }

/** 刚启动的 Pi 进程首条请求；Worker 控制 HTTP 客户端此时尚未创建。 */
const PI_RPC_HANDSHAKE_TIMEOUT_MS = 15_000

/** 低版本告警只打一次，避免每个会话刷一行。 */
let warnedBashBackgroundVersion = false

interface PiProviderMaterial {
  apiKey: string
  baseUrl: string
}

/** Loaded only after the managed Worker receives its bootstrap config. */
export async function createPiWorkerSession(
  config: ResolvedWorkerConfig,
): Promise<PiRuntimeSession> {
  if (!config.piAgentDir) {
    throw new Error('Pi Worker start config is missing piAgentDir')
  }
  if (!config.piSessionsRoot) {
    throw new Error('Pi Worker start config is missing piSessionsRoot')
  }

  const provider = config.provider
  const modelId = config.modelId
  const runtimeSessionId = config.runtimeSessionId ?? v7()
  // 会话文件放 session-stores，跟消息库同任务生命周期；agent dir 只放本次会话的
  // models.json/settings.json overlay，仍随任务目录清理。
  const piSessionDir = join(config.piSessionsRoot, runtimeSessionId)
  try {
    const product = await resolveSessionStartupProduct('pi')
    if (!product) {
      throw new Error('Pi is unavailable: pi is not installed or could not be started')
    }

    // 代码模式要求 1.1.0：0.99–1.0.4 的 --tools 不支持 +name 追加，实测会把工具
    // 清空成 0 个且不报错；低版本/无法识别一律提前失败，不能静默跑坏。
    const codemode = config.piCodemode === true
    if (codemode && !supportsPiCodemode(product.version)) {
      const current = extractSemver(product.version) ?? product.version ?? '未知'
      // 调用方会在句末补「。」，这里不带句号，避免拼出「。。」。
      throw new Error(`代码模式需要 Pi 1.1.0 或更高版本；当前版本 ${current}，请升级 Pi 后重试`)
    }

    const sessionFilePath = config.runtimeSessionId
      ? findSessionFileById(piSessionDir, config.runtimeSessionId)
      : undefined
    if (config.runtimeSessionId && !sessionFilePath) {
      throw new RuntimeWorkerResumeInvalidError(
        'not_found',
        `Pi session not found: ${config.runtimeSessionId}`,
      )
    }

    let env: Record<string, string>
    const args = ['--mode', 'rpc', '--no-extensions', '--no-prompt-templates', '--no-themes']
    // codemode 是内置扩展：--no-extensions 会一并关掉它，必须显式加载；
    // 只加 --tools +codemode 而不加载扩展会静默无效。
    if (codemode) args.push('--tools', '+codemode', '--extension', 'builtin:codemode')
    // bash 后台扩展只接管执行层：前台到点转后台、总时限兜底；低版本或物化失败时
    // 不传 --extension，保持 pi 内置 bash（没有默认超时，但与今天一致）。
    const bashBackgroundExtension = prepareBashBackgroundExtension(product.version)
    if (bashBackgroundExtension) args.push('--extension', bashBackgroundExtension)
    // 音视频理解扩展只对已实测的协议/端点/模型加载；其它情况保持 read 今天的行为。
    const mediaExtension = preparePiMediaExtension({
      version: product.version,
      modelApi: config.modelApi,
      originalBaseUrl: config.originalBaseUrl,
      modelId: config.modelId,
    })
    if (mediaExtension) args.push('--extension', mediaExtension)
    if (provider && modelId) {
      const material = resolveProviderMaterial(provider, config.providerEnv ?? {})
      writePiModelsJson(
        config.piAgentDir,
        provider,
        modelId,
        material.baseUrl,
        config.contextWindow,
        config.modelApi,
        isBailianOmniChat({
          modelApi: config.modelApi,
          modelId,
          originalBaseUrl: config.originalBaseUrl,
        }),
      )
      // 上下文压缩：pi 在 <agentDir>/settings.json 读 compaction.reserveTokens，
      // 触发点 = window - reserveTokens。只在窗口与阈值都明确时下发，否则交给 pi 默认。
      if (
        config.contextCompactionPercent != null &&
        config.contextWindow !== undefined &&
        config.contextWindow > 0
      ) {
        writePiCompactionSettings(
          config.piAgentDir,
          config.contextWindow,
          config.contextCompactionPercent,
        )
      }
      args.push('--provider', provider, '--model', modelId)
      if (config.reasoningEffort) args.push('--thinking', config.reasoningEffort)
      await ensurePiShellPath(config.piAgentDir)
      env = {
        ...config.runtimeEnv,
        ...config.providerEnv,
        PI_CODING_AGENT_DIR: config.piAgentDir,
        PI_CODING_AGENT_SESSION_DIR: piSessionDir,
      }
    } else {
      // Builtin mode: reuse the user's own pi config/login (default agent dir) and let
      // pi pick its configured default model. Session files still go to the product
      // session store so they share the message store's lifecycle.
      env = {
        ...stripRuntimeProviderEnv(config.runtimeEnv),
        PI_CODING_AGENT_SESSION_DIR: piSessionDir,
      }
    }
    if (config.systemPromptFile) args.push('--append-system-prompt', config.systemPromptFile)
    if (sessionFilePath) args.push('--session', sessionFilePath)
    else args.push('--session-id', runtimeSessionId)

    const sessionRef: { current: PiRuntimeSession | undefined } = { current: undefined }
    // pi 的 bin 是 `#!/usr/bin/env node`，Windows 上则是 npm .cmd shim。用引擎 Node
    // 显式执行真实 JS 入口，避免任务 workdir 的 PATH 劫持 shebang。
    const entry = resolveNodeScriptEntry(product.executable)
    let launchExecutable = product.executable
    let launchArgs = args
    if (entry) {
      const node = await resolveSessionStartupProduct('node')
      if (!node) throw new Error('Pi 需要 Node.js：无法在部署环境找到 node')
      launchExecutable = node.executable
      launchArgs = [entry, ...args]
    }
    const client = new PiRpcClient({
      executable: launchExecutable,
      args: launchArgs,
      cwd: config.workdir,
      env,
      label: 'pi',
      onEvent: (event) => sessionRef.current?.handleRpcEvent(event as PiEvent),
      onExit: (info) => sessionRef.current?.handleRpcExit(info),
    })

    try {
      const state = (await client.request({ type: 'get_state' }, PI_RPC_HANDSHAKE_TIMEOUT_MS)) as
        | { sessionId?: unknown }
        | undefined
      if (state?.sessionId !== runtimeSessionId) {
        throw new Error(
          `Pi rpc session mismatch: expected ${runtimeSessionId}, got ${String(state?.sessionId)}`,
        )
      }
    } catch (error) {
      await client.close().catch(() => undefined)
      if (config.runtimeSessionId) {
        const reason = classifyPiResumeFailure(error)
        if (reason) {
          throw new RuntimeWorkerResumeInvalidError(
            reason,
            error instanceof Error ? error.message : String(error),
            error,
          )
        }
      }
      throw error
    }

    const session = new PiRuntimeSession(config.sessionId, client, runtimeSessionId)
    sessionRef.current = session
    return session
  } catch (error) {
    if (config.runtimeSessionId) {
      const reason = classifyPiResumeFailure(error)
      if (reason) {
        throw new RuntimeWorkerResumeInvalidError(
          reason,
          error instanceof Error ? error.message : String(error),
          error,
        )
      }
    }
    throw error
  }
}

/**
 * 把本次会话的 provider/model 以 models.json 形式下发给 pi。
 *
 * 外置 pi 的模型目录来自内置 catalog + <agentDir>/models.json；BeeCodeAI 的自定义
 * baseUrl 与模型元数据必须经该文件注入（内嵌模式的 registerProvider 等价物）。
 * 文件不含任何 secret：API key 经 providerEnv 环境变量传入（ANTHROPIC_API_KEY /
 * OPENAI_API_KEY / DEEPSEEK_API_KEY）。
 */
function writePiModelsJson(
  piAgentDir: string,
  provider: string,
  modelId: string,
  baseUrl: string,
  contextWindow: number | undefined,
  modelApi: ResolvedWorkerConfig['modelApi'],
  bailianOmni: boolean,
): void {
  const api = modelApi === 'anthropic.messages' ? 'anthropic-messages' : 'openai-completions'
  const config = {
    providers: {
      [provider]: {
        baseUrl,
        api,
        models: [
          {
            id: modelId,
            name: modelId,
            reasoning: true,
            // Pi 的 openai provider 会把系统提示发成 developer，百炼只接受 system。
            ...(bailianOmni ? { compat: { supportsDeveloperRole: false } } : {}),
            input: ['text', 'image'],
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
            // 未声明窗口时不写该字段：Pi 对自定义模型用自身默认 128000，仍会按该窗口自动压缩。
            ...(contextWindow === undefined ? {} : { contextWindow }),
            maxTokens: 32_768,
          },
        ],
      },
    },
  }
  mkdirSync(piAgentDir, { recursive: true })
  writeFileSync(join(piAgentDir, 'models.json'), JSON.stringify(config, null, 2), {
    encoding: 'utf8',
    mode: 0o600,
  })
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function readPiSettings(path: string): Record<string, unknown> {
  let source: string
  try {
    source = readFileSync(path, 'utf8')
  } catch {
    return {}
  }
  try {
    const parsed: unknown = JSON.parse(source)
    return isRecord(parsed) ? parsed : {}
  } catch {
    // pi 自己也会忽略损坏的 settings 并以默认值继续；不要用一个坏文件阻断会话启动。
    console.warn(`[pi] cannot parse ${path}; rewriting it with the session compaction budget`)
    return {}
  }
}

/**
 * Pi 在 <agentDir>/settings.json 读 compaction.reserveTokens；压缩触发点 =
 * 窗口 - reserveTokens，因此按 daemon 的百分比反推 reserveTokens 并合并已有设置。
 * 只改 compaction 子项，保留其它会话/用户设置（resume 会复用同一 agent dir）。
 */
function writePiCompactionSettings(
  piAgentDir: string,
  contextWindow: number,
  percent: number,
): void {
  const settingsPath = join(piAgentDir, 'settings.json')
  const existing = readPiSettings(settingsPath)
  const compaction = isRecord(existing.compaction) ? existing.compaction : {}
  const reserveTokens = contextWindow - Math.floor((contextWindow * percent) / 100)
  const merged = { ...existing, compaction: { ...compaction, reserveTokens } }
  mkdirSync(piAgentDir, { recursive: true })
  // 先删后建：writeFileSync 的 mode 只在新建文件时生效，重开的会话目录也要是 0600。
  rmSync(settingsPath, { force: true })
  writeFileSync(settingsPath, `${JSON.stringify(merged, null, 2)}\n`, {
    encoding: 'utf8',
    mode: 0o600,
  })
}

/**
 * 恢复预检：在本会话的 session 目录中，按 JSONL 首行 header 的 id 定位会话文件。
 *
 * pi 对 `--session <path>` 缺文件的处理不构成诚实失败，`--session-id` 未命中时会
 * 静默新建空会话；两者都不能作为 resume-invalid 的判定依据，因此由适配器预检并
 * 显式分类，未命中即 not_found，不让静默丢历史发生。
 *
 * 目录由 session-stores/{taskId}/pi/<runtimeSessionId> 固定，一个会话最多一个文件；
 * 不递归扫描，也不依赖 pi 的文件名格式。
 */
export function findSessionFileById(
  sessionDir: string,
  runtimeSessionId: string,
): string | undefined {
  let entries: string[]
  try {
    entries = readdirSync(sessionDir)
  } catch {
    return undefined
  }
  for (const entry of entries) {
    if (!entry.endsWith('.jsonl')) continue
    const filePath = join(sessionDir, entry)
    let header: unknown
    try {
      const firstLine = readFileSync(filePath, 'utf8').split('\n', 1)[0] ?? ''
      header = JSON.parse(firstLine)
    } catch {
      // 无法解析的文件不属于目标 id；跳过，不放大为 corrupt。
      continue
    }
    if (
      header !== null &&
      typeof header === 'object' &&
      (header as Record<string, unknown>).id === runtimeSessionId
    ) {
      return filePath
    }
  }
  return undefined
}

function resolveProviderMaterial(
  provider: string,
  env: Record<string, string>,
): PiProviderMaterial {
  const prefix = provider.toUpperCase()
  const apiKey = env[`${prefix}_API_KEY`]?.trim()
  const baseUrl = env[`${prefix}_BASE_URL`]?.trim()
  if (!apiKey || !baseUrl) {
    throw new Error(`Pi provider material is incomplete: ${provider}`)
  }
  return { apiKey, baseUrl }
}

/**
 * pi 版本满足才物化并加载 bash 后台扩展；低版本或物化失败都保持内置 bash。
 *
 * 扩展加载失败会让 pi 直接退出，所以物化失败时必须不传 --extension；坏文件由
 * daemon 单测（真实 pi 加载一次）拦住，运行期不做校验或探针。
 */
export function prepareBashBackgroundExtension(version: string | undefined): string | undefined {
  if (!supportsPiBashBackground(version)) {
    if (!warnedBashBackgroundVersion) {
      warnedBashBackgroundVersion = true
      console.warn(
        `[pi] bash background extension needs Pi ${PI_BASH_BACKGROUND_MIN_VERSION} or newer; keeping the built-in bash tool`,
      )
    }
    return undefined
  }
  return materializePiBashBackgroundExtension()
}

export function classifyPiResumeFailure(error: unknown): PiResumeInvalidReason | undefined {
  if (error instanceof RuntimeWorkerResumeInvalidError) return error.reason
  const message = (error instanceof Error ? error.message : String(error)).toLowerCase()
  if (/session[^\n]*(not found|does not exist)|no session[^\n]*found/.test(message)) {
    return 'not_found'
  }
  if (
    /corrupt|malformed|invalid json|parse error|unexpected token|not a valid pi session/.test(
      message,
    )
  ) {
    return 'corrupt'
  }
  if (/incompatible|unsupported session|session version|schema version/.test(message)) {
    return 'incompatible'
  }
  return undefined
}
