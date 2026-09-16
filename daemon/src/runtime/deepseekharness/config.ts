import { mkdir, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { parseModelWithContextWindow } from '../../services/model-utils'
import { taskSessionsDir } from '../../services/task-paths'

export type DeepSeekHarnessModelApi = 'anthropic.messages' | 'openai.chat' | 'openai.responses'

export interface DeepSeekHarnessProviderConfig {
  api: 'anthropic-messages' | 'openai-completions' | 'openai-responses'
  apiKey: string
  baseURL: string
  model: string
  contextWindow?: number
}

export interface DeepSeekHarnessLaunch {
  directory: string
  patchPath: string
}

export function isOfficialDeepSeekBaseURL(baseURL: string): boolean {
  try {
    const hostname = new URL(baseURL).hostname.toLowerCase()
    return hostname === 'api.deepseek.com' || hostname.endsWith('.deepseek.com')
  } catch {
    return false
  }
}

/**
 * DSH 内置的 persona 文案，逐字取自 `@deepseek-ai/dsh-acp-app` 的 `cordis.patch.yml`。
 *
 * launch patch 里 `system-prompt.config` 是**整块替换**（不是逐键合并）：只写我们要的键，
 * 就会静默顶掉这两行内置文案，所以必须原样写回。
 */
const DSH_BUILTIN_PERSONA_PREFIX = 'You are a coding agent powered by the {{model}} model.'
const DSH_BUILTIN_PERSONA_SUFFIX = 'Your working directory is {{cwd}}.'

const LITERAL_SYSTEM_PROMPT_PLUGIN = `export const name = 'beecodeai-literal-system-prompt'
export const inject = ['systemPrompt']

export function apply(ctx, config) {
  ctx.effect(
    () => ctx.systemPrompt.variable('beecodeai_system_prompt', () => config.text),
    'beecodeai literal system prompt variable',
  )
}
`

export function resolveDeepSeekHarnessProvider(
  modelApi: DeepSeekHarnessModelApi | undefined,
  providerEnv: Record<string, string>,
): DeepSeekHarnessProviderConfig {
  if (!modelApi) throw new Error('DeepSeek Harness requires an explicit Model API')
  const anthropic = modelApi === 'anthropic.messages'
  const apiKey = providerEnv[anthropic ? 'ANTHROPIC_AUTH_TOKEN' : 'OPENAI_API_KEY']?.trim()
  const baseURL = providerEnv[anthropic ? 'ANTHROPIC_BASE_URL' : 'OPENAI_BASE_URL']?.trim()
  const rawModel = providerEnv[anthropic ? 'ANTHROPIC_MODEL' : 'OPENAI_MODEL']?.trim()
  if (!apiKey) throw new Error('DeepSeek Harness provider API key is required')
  if (!baseURL) throw new Error('DeepSeek Harness provider Base URL is required')
  if (!rawModel) throw new Error('DeepSeek Harness provider model is required')
  const parsed = parseModelWithContextWindow(rawModel)
  if (!parsed?.clean) throw new Error('DeepSeek Harness provider model is invalid')
  return {
    api:
      modelApi === 'anthropic.messages'
        ? 'anthropic-messages'
        : modelApi === 'openai.chat'
          ? 'openai-completions'
          : 'openai-responses',
    apiKey,
    baseURL,
    model: parsed.clean,
    ...(parsed.contextWindow === undefined ? {} : { contextWindow: parsed.contextWindow }),
  }
}

export function buildDeepSeekHarnessPatch(options: {
  pluginUrl: string
  systemPrompt: string
  workdir: string
  provider: Omit<DeepSeekHarnessProviderConfig, 'apiKey'>
}): unknown[] {
  const official =
    options.provider.api === 'openai-completions' &&
    isOfficialDeepSeekBaseURL(options.provider.baseURL)
  const model = {
    id: options.provider.model,
    ...(options.provider.contextWindow === undefined
      ? {}
      : { contextWindow: options.provider.contextWindow }),
  }
  const imageCapableModel = { ...model, inputModalities: ['text', 'image'] }
  return [
    {
      id: 'system-prompt',
      // `persona` 不是 `@deepseek-ai/dsh-system-prompt` 的 Config 键（zod 非 strict 会静默剥离未知键），
      // 规则的承载键是 `personaSuffix`；config 整块替换，内置两行必须逐字写回。
      config: {
        personaPrefix: DSH_BUILTIN_PERSONA_PREFIX,
        personaSuffix: `{{beecodeai_system_prompt}}\n\n${DSH_BUILTIN_PERSONA_SUFFIX}`,
      },
    },
    {
      insert: [
        {
          id: 'beecodeai-literal-system-prompt',
          name: options.pluginUrl,
          config: { text: options.systemPrompt },
        },
        // native + PTC 同时开启。worker-thread 自己 provision `codeRuntime`，
        // 不要再插 `@deepseek-ai/dsh-code-runtime`（两行都在会 boot 失败：service "codeRuntime" has been registered）。
        {
          id: 'beecodeai-code-runtime-worker-thread',
          name: '@deepseek-ai/dsh-code-runtime-worker-thread',
        },
      ],
    },
    // `both` = 25 个原生工具 schema 与 PTC 的 `run_code`（+ 生成的 TS SDK）同时可见。
    { id: 'tools', config: { mode: 'both' } },
    {
      id: 'sandbox-policy',
      config: { mode: 'danger-full-access', workspaceRoot: options.workdir },
    },
    { id: 'approval', config: { policy: 'never' } },
    { id: 'permission', disabled: true },
    official
      ? {
          id: 'llm-deepseek',
          config: {
            apiKeyEnv: 'DSH_BEECODEAI_API_KEY',
            baseURL: options.provider.baseURL,
            models: [imageCapableModel],
          },
        }
      : {
          id: 'llm-pi-ai',
          config: {
            providers: {
              'beecodeai-runtime': {
                apiKeyEnv: 'DSH_BEECODEAI_API_KEY',
                api: options.provider.api,
                baseURL: options.provider.baseURL,
                defaultInput: ['text', 'image'],
                models: [imageCapableModel],
              },
            },
          },
        },
    {
      id: 'acp',
      config: {
        provider: official ? 'deepseek-official' : 'beecodeai-runtime',
        model: options.provider.model,
      },
    },
  ]
}

export async function materializeDeepSeekHarnessLaunch(options: {
  taskId: number
  sessionId: number
  workerInstanceId: string
  workdir: string
  systemPrompt: string
  providerEnv: Record<string, string>
  modelApi: DeepSeekHarnessModelApi | undefined
}): Promise<DeepSeekHarnessLaunch> {
  const provider = resolveDeepSeekHarnessProvider(options.modelApi, options.providerEnv)
  const directory = join(
    taskSessionsDir(options.taskId),
    `deepseekharness-${options.sessionId}-${options.workerInstanceId}`,
  )
  const pluginPath = join(directory, 'literal-system-prompt.mjs')
  const patchPath = join(directory, 'launch.yml')
  try {
    await mkdir(directory, { recursive: true, mode: 0o700 })
    await writeFile(pluginPath, LITERAL_SYSTEM_PROMPT_PLUGIN, { encoding: 'utf8', mode: 0o600 })
    const patch = buildDeepSeekHarnessPatch({
      pluginUrl: pathToFileURL(pluginPath).href,
      systemPrompt: options.systemPrompt,
      workdir: options.workdir,
      provider: {
        api: provider.api,
        baseURL: provider.baseURL,
        model: provider.model,
        ...(provider.contextWindow === undefined ? {} : { contextWindow: provider.contextWindow }),
      },
    })
    await writeFile(patchPath, JSON.stringify(patch), { encoding: 'utf8', mode: 0o600 })
    return { directory, patchPath }
  } catch (error) {
    await rm(directory, { recursive: true, force: true })
    throw error
  }
}
