import { mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { v7 } from 'uuid'
import { ensurePiShellPath } from '../../services/git-dependency'
import { resolveExternalProduct, resolveNodeScriptEntry } from '../external-product'
import { stripRuntimeProviderEnv } from '../provider-env'
import {
  type ResolvedWorkerConfig,
  RuntimeWorkerResumeInvalidError,
  type RuntimeWorkerResumeInvalidReason,
} from '../worker/worker-protocol'
import type { PiEvent } from './converter'
import { PiRuntimeSession } from './PiRuntimeSession'
import { PiRpcClient } from './rpc-client'

export type PiResumeInvalidReason = RuntimeWorkerResumeInvalidReason
export { RuntimeWorkerResumeInvalidError as PiResumeInvalidError }

/** pi 进程握手与 RPC 请求的超时；小于 daemon→Worker HTTP 10s 上限的调用面。 */
const PI_RPC_HANDSHAKE_TIMEOUT_MS = 8_000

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

  const provider = config.provider
  const modelId = config.modelId
  const runtimeSessionId = config.runtimeSessionId ?? v7()
  try {
    const product = await resolveExternalProduct('pi')
    if (!product) {
      throw new Error('Pi is unavailable: pi is not installed or could not be started')
    }

    const sessionFilePath = config.runtimeSessionId
      ? findSessionFileById(config.piAgentDir, config.runtimeSessionId)
      : undefined
    if (config.runtimeSessionId && !sessionFilePath) {
      throw new RuntimeWorkerResumeInvalidError(
        'not_found',
        `Pi session not found: ${config.runtimeSessionId}`,
      )
    }

    let env: Record<string, string>
    const args = ['--mode', 'rpc', '--no-extensions', '--no-prompt-templates', '--no-themes']
    if (provider && modelId) {
      const material = resolveProviderMaterial(provider, config.providerEnv ?? {})
      writePiModelsJson(
        config.piAgentDir,
        provider,
        modelId,
        material.baseUrl,
        config.contextWindow,
        config.modelApi,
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
      env = { ...config.runtimeEnv, ...config.providerEnv, PI_CODING_AGENT_DIR: config.piAgentDir }
    } else {
      // Builtin mode: reuse the user's own pi config/login (default agent dir),
      // keep this session's files in the task-private session dir, and let pi
      // pick its configured default model.
      args.push('--session-dir', config.piAgentDir)
      env = { ...stripRuntimeProviderEnv(config.runtimeEnv) }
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
      const node = await resolveExternalProduct('node')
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
 * 恢复预检：在 pi agent dir（及同任务下其他 pi-agent-* 目录）的 sessions 中，
 * 按 JSONL 首行 header 的 id 定位会话文件。
 *
 * pi 对 `--session <path>` 缺文件的处理不构成诚实失败，`--session-id` 未命中时会
 * 静默新建空会话；两者都不能作为 resume-invalid 的判定依据，因此由适配器预检并
 * 显式分类，未命中即 not_found，不让静默丢历史发生。
 *
 * 扫描同任务的全部 pi-agent-* 目录：resume 的业务 sessionId 可能不同于创建时
 * （daemon 重排），runtime 会话文件的实际归属以 header id 为准。
 */
export function findSessionFileById(
  piAgentDir: string,
  runtimeSessionId: string,
): string | undefined {
  // Provider mode stores sessions under <agentDir>/sessions; builtin mode passes
  // the task-private dir as --session-dir, whose layout is owned by pi. Scan the
  // agent dir recursively (plus sibling task dirs for cross-session resume) so
  // both layouts are found by the JSONL header id.
  const scanRoots = [piAgentDir]
  const siblingRoot = dirname(piAgentDir)
  let siblings: string[] = []
  try {
    siblings = readdirSync(siblingRoot, { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && entry.name.startsWith('pi-agent-'))
      .map((entry) => entry.name)
      .filter((name) => join(siblingRoot, name) !== piAgentDir)
      .map((name) => join(siblingRoot, name))
  } catch {
    // 父目录不可读时只扫描本会话目录
  }
  scanRoots.push(...siblings)
  for (const sessionsRoot of scanRoots) {
    let entries: string[]
    try {
      entries = readdirSync(sessionsRoot, { recursive: true }).map((entry) => String(entry))
    } catch {
      continue
    }
    for (const entry of entries) {
      if (!entry.endsWith('.jsonl')) continue
      const filePath = join(sessionsRoot, entry)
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
