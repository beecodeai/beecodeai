import { mkdir, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { parseModelWithContextWindow } from '../../services/model-utils'
import { taskSessionsDir } from '../../services/task-paths'
import { DEEPSEEK_HARNESS_APP_PLUGIN_SOURCE } from './app-plugin'
import { usesToolRegistryPlugins } from './compatibility'
import { getDeepSeekHarnessVersion } from './version'

export type DeepSeekHarnessModelApi = 'anthropic.messages' | 'openai.chat' | 'openai.responses'

/**
 * DSH `tools` 插件的呈现模式：`native` 只暴露原生工具 schema，`ptc` 只暴露 `run_code`
 * 与生成的 SDK。NULL/缺省 = `ptc`（默认模式）。
 */
export type DeepSeekHarnessToolsMode = 'native' | 'ptc'

/**
 * DSH 可选推理强度。`off`（关闭思考）不暴露：官方适配器能真关，但非官方
 * `llm-pi-ai` 路由只能把它映射成「不下发」，wire 与「默认」相同，属静默无效。
 */
export type DeepSeekHarnessReasoningEffort = 'low' | 'high' | 'max'

const DEEPSEEK_HARNESS_REASONING_EFFORTS = new Set<DeepSeekHarnessReasoningEffort>([
  'low',
  'high',
  'max',
])

/** `llm-pi-ai` 模型声明：把 DSH 档位映射到 provider wire 的拼写。 */
const PI_AI_REASONING_EFFORTS: Record<DeepSeekHarnessReasoningEffort, string> = {
  low: 'low',
  high: 'high',
  max: 'max',
}

function parseReasoningEffort(
  value: string | undefined,
): DeepSeekHarnessReasoningEffort | undefined {
  if (value === undefined || value === '') return undefined
  if (!DEEPSEEK_HARNESS_REASONING_EFFORTS.has(value as DeepSeekHarnessReasoningEffort)) {
    throw new Error(`DeepSeek Harness reasoning effort 只能是 low、high、max（收到 "${value}"）`)
  }
  return value as DeepSeekHarnessReasoningEffort
}

export interface DeepSeekHarnessProviderConfig {
  api: 'anthropic-messages' | 'openai-completions' | 'openai-responses'
  apiKey: string
  baseURL: string
  /** 改写为观测网关前的原始 Base URL；只用于 host 敏感判定。 */
  originalBaseURL?: string
  model: string
  contextWindow?: number
}

export interface DeepSeekHarnessLaunch {
  directory: string
  patchPath: string
}

/**
 * Official DeepSeek's Anthropic Messages endpoint. Mirrors the bundled
 * `dsh-llm-deepseek` adapter's public `PUBLIC_BASE_URL` (its config default).
 * A daemon contract test pins the two values together.
 */
export const OFFICIAL_DEEPSEEK_MESSAGES_BASE = 'https://api.deepseek.com/anthropic'

/** Normalize a base URL for equality: lowercased host, default ports dropped, trailing slashes removed. */
function normalizeBaseUrl(baseURL: string): string | undefined {
  try {
    const url = new URL(baseURL)
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return undefined
    const defaultPort =
      (url.protocol === 'https:' && url.port === '443') ||
      (url.protocol === 'http:' && url.port === '80')
    const port = url.port === '' || defaultPort ? '' : `:${url.port}`
    const pathname = url.pathname.replace(/\/+$/u, '')
    return `${url.protocol}//${url.hostname.toLowerCase()}${port}${pathname}`
  } catch {
    return undefined
  }
}

/**
 * Match the configured base URL against DeepSeek's official Messages endpoint.
 * Used for the adapter route key (the selected protocol's base) and for the UI
 * recommendation key (the provider's anthropic URL).
 */
export function isOfficialDeepSeekMessagesBaseURL(baseURL: string | null | undefined): boolean {
  if (!baseURL) return false
  return normalizeBaseUrl(baseURL) === OFFICIAL_DEEPSEEK_MESSAGES_BASE
}

/** DSH 官方 DeepSeek 通道默认窗口（与 patch defaultContextWindow 同源）。 */
export const DSH_OFFICIAL_DEFAULT_CONTEXT_WINDOW = 1_000_000
/** DSH pi-ai 通道默认窗口（与 patch defaultContextWindow 同源）。 */
export const DSH_PI_AI_DEFAULT_CONTEXT_WINDOW = 262_144

/**
 * 各协议的引擎默认窗口：官方 DeepSeek 的 anthropic 通道 1M，其余 262,144。
 * 只返回该 runtime 支持的协议；非 DSH runtime 由调用方返回 null。
 */
export function resolveDshDefaultContextWindows(
  anthropicUrl: string | null | undefined,
): Record<DeepSeekHarnessModelApi, number> {
  const official = isOfficialDeepSeekMessagesBaseURL(anthropicUrl)
  return {
    'anthropic.messages': official
      ? DSH_OFFICIAL_DEFAULT_CONTEXT_WINDOW
      : DSH_PI_AI_DEFAULT_CONTEXT_WINDOW,
    'openai.chat': DSH_PI_AI_DEFAULT_CONTEXT_WINDOW,
    'openai.responses': DSH_PI_AI_DEFAULT_CONTEXT_WINDOW,
  }
}

/**
 * The protocol the UI should recommend: the one that routes through the official
 * adapter. Only official DeepSeek (its anthropic URL matches the default) on a
 * runtime that speaks Anthropic Messages qualifies.
 */
export function resolveRecommendedModelApi(
  supportedModelApis: readonly string[],
  anthropicUrl: string | null | undefined,
): 'anthropic.messages' | null {
  return supportedModelApis.includes('anthropic.messages') &&
    isOfficialDeepSeekMessagesBaseURL(anthropicUrl)
    ? 'anthropic.messages'
    : null
}

/**
 * 提示词承载：由我们自己的插件注册 prompt section + variable，**不覆盖**
 * `system-prompt` 插件的 `config`。
 *
 * 原因（#43427 实测）：`@deepseek-ai/dsh-system-prompt` 的 config 键跨版本改过名
 * （0.1.2-rc.1 是 `persona`，0.1.3-alpha.2 起是 `personaPrefix`/`personaSuffix`）。
 * 写它不认识的键不会报错、也不会被剥离，只是插件从不读它 ⇒ 规则静默丢失。
 * `ctx.systemPrompt.section()/variable()` 两个版本都在，且该 API 一旦变化会在插件
 * 加载时抛错（fail-loud），不会静默。
 *
 * section 文本只放 `{{beecodeai_system_prompt}}`，规则正文走 variable 值：section
 * 文本会被 `{{...}}` 插值（DSH 没有大括号转义），而替换值不会被二次扫描，因此规则里
 * 出现字面 `{{...}}` 也安全。
 */
const LITERAL_SYSTEM_PROMPT_PLUGIN = `export const name = 'beecodeai-literal-system-prompt'
export const inject = ['systemPrompt']

export function apply(ctx, config) {
  ctx.effect(
    () => ctx.systemPrompt.variable('beecodeai_system_prompt', () => config.text),
    'beecodeai literal system prompt variable',
  )
  ctx.effect(
    () => ctx.systemPrompt.section({
      name: 'beecodeai:system-prompt',
      order: 10200,
      text: '{{beecodeai_system_prompt}}',
    }),
    'beecodeai system prompt section',
  )
}
`

export function resolveDeepSeekHarnessProvider(
  modelApi: DeepSeekHarnessModelApi | undefined,
  providerEnv: Record<string, string>,
  originalBaseUrl?: string,
): DeepSeekHarnessProviderConfig {
  if (!modelApi) throw new Error('DeepSeek Harness 需要显式指定 Model API')
  const anthropic = modelApi === 'anthropic.messages'
  const apiKey = providerEnv[anthropic ? 'ANTHROPIC_AUTH_TOKEN' : 'OPENAI_API_KEY']?.trim()
  const baseURL = providerEnv[anthropic ? 'ANTHROPIC_BASE_URL' : 'OPENAI_BASE_URL']?.trim()
  const rawModel = providerEnv[anthropic ? 'ANTHROPIC_MODEL' : 'OPENAI_MODEL']?.trim()
  if (!apiKey) throw new Error('DeepSeek Harness 需要 Provider API Key')
  if (!baseURL) throw new Error('DeepSeek Harness 需要 Provider Base URL')
  if (!rawModel) throw new Error('DeepSeek Harness 需要 Provider Model')
  const parsed = parseModelWithContextWindow(rawModel)
  if (!parsed?.clean) throw new Error('DeepSeek Harness Provider Model 无效')
  return {
    api:
      modelApi === 'anthropic.messages'
        ? 'anthropic-messages'
        : modelApi === 'openai.chat'
          ? 'openai-completions'
          : 'openai-responses',
    apiKey,
    baseURL,
    ...(originalBaseUrl ? { originalBaseURL: originalBaseUrl } : {}),
    model: parsed.clean,
    ...(parsed.contextWindow === undefined ? {} : { contextWindow: parsed.contextWindow }),
  }
}

/**
 * The LLM route id the app plugin must select. The bundled llm-deepseek adapter
 * speaks Anthropic Messages, so only the selected protocol's own base URL can
 * route there: the base is compared before the observation gateway rewrites it.
 * Every other route goes to our pi-ai route.
 */
export function resolveDeepSeekHarnessProviderId(provider: {
  baseURL: string
  originalBaseURL?: string
}): string {
  return isOfficialDeepSeekMessagesBaseURL(provider.originalBaseURL ?? provider.baseURL)
    ? 'deepseek-official'
    : 'beecodeai-runtime'
}

export function buildDeepSeekHarnessPatch(options: {
  pluginUrl: string
  appPluginUrl: string
  systemPrompt: string
  workdir: string
  /** 缺省 = 内置模式：不覆写 DSH 自己的 LLM 插件，由引擎自身配置/凭证决定模型。 */
  provider?: Omit<DeepSeekHarnessProviderConfig, 'apiKey'>
  toolsMode?: DeepSeekHarnessToolsMode
  reasoningEffort?: string
  contextCompactionPercent?: number | null
  /** 已解析的引擎版本：0.2.2 起 tools.mode 被移除，PTC 改为挂 executor 插件。 */
  dshVersion?: string
}): unknown[] {
  const toolsMode = options.toolsMode ?? 'ptc'
  const toolsEntries = buildToolsEntries(toolsMode, options.dshVersion)
  const provider = options.provider
  let providerId: string | undefined
  const llmEntries: unknown[] = []
  if (provider) {
    providerId = resolveDeepSeekHarnessProviderId(provider)
    const official = providerId === 'deepseek-official'
    const reasoningEffort = parseReasoningEffort(options.reasoningEffort)
    const model = {
      id: provider.model,
      ...(provider.contextWindow === undefined ? {} : { contextWindow: provider.contextWindow }),
    }
    const imageCapableModel = { ...model, inputModalities: ['text', 'image'] }
    // 只有选中档位时才声明 pi-ai 的 reasoning 能力，保证「默认」的 patch 与现状逐字节一致。
    const piAiModel =
      reasoningEffort === undefined
        ? imageCapableModel
        : { ...imageCapableModel, reasoningEfforts: PI_AI_REASONING_EFFORTS }
    llmEntries.push(
      official
        ? {
            id: 'llm-deepseek',
            config: {
              apiKeyEnv: 'DSH_BEECODEAI_API_KEY',
              baseURL: provider.baseURL,
              defaultContextWindow: DSH_OFFICIAL_DEFAULT_CONTEXT_WINDOW,
              models: [imageCapableModel],
              ...(reasoningEffort === undefined ? {} : { reasoningEffort }),
            },
          }
        : {
            id: 'llm-pi-ai',
            config: {
              providers: {
                'beecodeai-runtime': {
                  apiKeyEnv: 'DSH_BEECODEAI_API_KEY',
                  api: provider.api,
                  baseURL: provider.baseURL,
                  defaultContextWindow: DSH_PI_AI_DEFAULT_CONTEXT_WINDOW,
                  defaultInput: ['text', 'image'],
                  models: [piAiModel],
                  ...(reasoningEffort === undefined ? {} : { reasoning: reasoningEffort }),
                },
              },
            },
          },
    )
  }
  return [
    // 官方 ACP app 行整体停用：单条 stdio 由我们自己的 app 插件持有。
    { id: 'acp-app-startup', disabled: true },
    { id: 'acp', disabled: true },
    {
      insert: [
        {
          id: 'beecodeai-literal-system-prompt',
          name: options.pluginUrl,
          config: { text: options.systemPrompt },
        },
        {
          id: 'beecodeai-dsh',
          name: options.appPluginUrl,
          config: {
            ...(provider && providerId ? { provider: providerId } : {}),
            ...(provider ? { model: provider.model } : {}),
            cwd: options.workdir,
          },
        },
        // PTC runtime 由 acp 默认 profile 提供（id `ptc-runtime` = @deepseek-ai/dsh-ptc-runtime-node）；
        // 0.2.0 起旧的 worker-thread 包已删除，插入只会触发 "1 entry did not activate"。
      ],
    },
    ...toolsEntries,
    {
      id: 'sandbox-policy',
      config: { mode: 'danger-full-access', workspaceRoot: options.workdir },
    },
    { id: 'approval', config: { policy: 'never' } },
    { id: 'permission', disabled: true },
    ...llmEntries,
    {
      id: 'compaction-basic',
      config: { thresholdRatio: (options.contextCompactionPercent ?? 60) / 100 },
    },
  ]
}

/**
 * 工具注册插件的 id。插件在 0.2.3-alpha.3 改过名，而 launch patch 按 id 匹配 base
 * profile——用错 id 不会报错，只会被静默忽略，PTC 就不生效（模型直接看到全部原生工具）。
 * 所以 id 必须跟着引擎版本选，且只有这一处映射。
 */
function toolRegistryPluginIds(
  dshVersion: string | undefined,
): { native: string; ptc: string } | undefined {
  if (usesToolRegistryPlugins(dshVersion)) {
    return { native: 'tool-registry-native', ptc: 'tool-registry-ptc' }
  }
  if (usesToolExecutorPlugins(dshVersion)) {
    return { native: 'tool-executor-native', ptc: 'tool-executor-ptc' }
  }
  return undefined
}

/**
 * tools 呈现模式的挂载方式。
 *
 * 0.2.2 起 dsh 把 tools.mode 改成 z.never()（"Removed. Mount a native or PTC tool
 * executor instead."）：继续传会让 tools 插件配置校验失败，agent-loop 因此注册不上
 * agent factory，会话创建直接报 "no agent factory registered (load an agent-loop
 * plugin)"。旧版（≤0.2.1）用 tools.mode 选择呈现方式；0.2.2 起用注册插件——
 * ptc 停掉 native 行、挂上 ptc 行，native 保持默认的注册器。
 */
function buildToolsEntries(
  toolsMode: DeepSeekHarnessToolsMode,
  dshVersion: string | undefined,
): unknown[] {
  const ids = toolRegistryPluginIds(dshVersion)
  if (!ids) return [{ id: 'tools', config: { mode: toolsMode } }]
  // ptc 行必须显式 disabled:false：patch 只覆盖给出的字段，base 层默认把它关着。
  return toolsMode === 'ptc'
    ? [
        { id: ids.native, disabled: true },
        { id: ids.ptc, disabled: false },
      ]
    : []
}

/**
 * executor 插件存在区间：0.2.2 起，到 0.2.3-alpha.3 改名为 registry 插件为止。
 *
 * 按数字版本判定，预发布版与正式版同形态；与 `usesToolRegistryPlugins` 互斥。
 */
export function usesToolExecutorPlugins(version: string | undefined): boolean {
  if (usesToolRegistryPlugins(version)) return false
  const match = version?.match(/^(\d+)\.(\d+)\.(\d+)/)
  if (!match) return false
  const major = Number(match[1])
  const minor = Number(match[2])
  const patch = Number(match[3])
  return major > 0 || minor > 2 || (minor === 2 && patch >= 2)
}

export async function materializeDeepSeekHarnessLaunch(options: {
  taskId: number
  sessionId: number
  workerInstanceId: string
  workdir: string
  systemPrompt: string
  providerEnv: Record<string, string>
  modelApi: DeepSeekHarnessModelApi | undefined
  originalBaseUrl?: string
  toolsMode?: DeepSeekHarnessToolsMode
  reasoningEffort?: string
  contextCompactionPercent?: number | null
  /**
   * 已解析的引擎版本。调用方用临时 prefix 装了一份引擎时（升级探针）必须传，
   * 否则这里会解析到机器上另一份安装，按错的版本选插件 id。
   */
  dshVersion?: string
}): Promise<DeepSeekHarnessLaunch> {
  // Builtin mode (no modelApi) skips the product provider and lets DSH use its
  // own profile adapters / credentials / default model.
  const provider =
    options.modelApi === undefined
      ? undefined
      : resolveDeepSeekHarnessProvider(
          options.modelApi,
          options.providerEnv,
          options.originalBaseUrl,
        )
  const directory = join(
    taskSessionsDir(options.taskId),
    `deepseekharness-${options.sessionId}-${options.workerInstanceId}`,
  )
  const pluginPath = join(directory, 'literal-system-prompt.mjs')
  const appPluginPath = join(directory, 'beecodeai-dsh.mjs')
  const patchPath = join(directory, 'launch.yml')
  try {
    await mkdir(directory, { recursive: true, mode: 0o700 })
    await writeFile(pluginPath, LITERAL_SYSTEM_PROMPT_PLUGIN, { encoding: 'utf8', mode: 0o600 })
    await writeFile(appPluginPath, DEEPSEEK_HARNESS_APP_PLUGIN_SOURCE, {
      encoding: 'utf8',
      mode: 0o600,
    })
    // 版本只影响 tools 挂载形态；解析失败不阻断物化——真正的引擎错误仍由 worker 报，
    // 这里回落到旧形态，保持与物化前一致的失败语义。
    const dshVersion =
      options.dshVersion ?? (await getDeepSeekHarnessVersion().catch(() => undefined))
    const patch = buildDeepSeekHarnessPatch({
      pluginUrl: pathToFileURL(pluginPath).href,
      appPluginUrl: pathToFileURL(appPluginPath).href,
      systemPrompt: options.systemPrompt,
      workdir: options.workdir,
      ...(provider
        ? {
            provider: {
              api: provider.api,
              baseURL: provider.baseURL,
              ...(provider.originalBaseURL ? { originalBaseURL: provider.originalBaseURL } : {}),
              model: provider.model,
              ...(provider.contextWindow === undefined
                ? {}
                : { contextWindow: provider.contextWindow }),
            },
          }
        : {}),
      ...(options.toolsMode === undefined ? {} : { toolsMode: options.toolsMode }),
      ...(dshVersion === undefined ? {} : { dshVersion }),
      ...(options.reasoningEffort === undefined
        ? {}
        : { reasoningEffort: options.reasoningEffort }),
      contextCompactionPercent: options.contextCompactionPercent,
    })
    await writeFile(patchPath, JSON.stringify(patch), { encoding: 'utf8', mode: 0o600 })
    return { directory, patchPath }
  } catch (error) {
    await rm(directory, { recursive: true, force: true })
    throw error
  }
}
