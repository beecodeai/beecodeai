import { parseModelWithContextWindow } from '../../services/model-utils'

const REASONING_EFFORTS = new Set(['minimal', 'low', 'medium', 'high', 'xhigh'])

export type CodexReasoningEffort = 'minimal' | 'low' | 'medium' | 'high' | 'xhigh'

export interface CodexConfig {
  apiKey: string
  baseUrl?: string
  model?: string
  catalogWindow?: number
  /** Builtin mode leaves effort to the engine's own config (undefined). */
  effort?: CodexReasoningEffort
}

export function parseCodexConfig(env: Record<string, string>): CodexConfig {
  const apiKey = (env.OPENAI_API_KEY ?? '').trim()
  // Builtin mode: no product provider config; codex uses its own login/config.
  const builtin = apiKey === ''

  const parsedModel = parseModelWithContextWindow(env.OPENAI_MODEL)
  const explicitWindow = (env.OPENAI_MODEL_CONTEXT_WINDOW ?? '').trim()
  const catalogWindow = explicitWindow ? Number(explicitWindow) : parsedModel?.contextWindow
  if (catalogWindow !== undefined && (!Number.isInteger(catalogWindow) || catalogWindow <= 0)) {
    throw new Error('CodexRuntime: OPENAI_MODEL_CONTEXT_WINDOW must be a positive integer')
  }

  const rawEffort = (env.OPENAI_MODEL_REASONING_EFFORT ?? '').trim()
  // In builtin mode do not force 'medium': that would override the reasoning
  // effort configured in the user's own ~/.codex/config.toml.
  const effort: CodexReasoningEffort | undefined = builtin
    ? undefined
    : ((rawEffort || 'medium') as CodexReasoningEffort)
  if (effort !== undefined && !REASONING_EFFORTS.has(effort)) {
    throw new Error(
      'CodexRuntime: OPENAI_MODEL_REASONING_EFFORT must be one of minimal, low, medium, high, xhigh',
    )
  }

  return {
    apiKey,
    baseUrl: (env.OPENAI_BASE_URL ?? '').trim() || undefined,
    model: parsedModel?.clean || undefined,
    catalogWindow,
    effort,
  }
}

function tomlString(value: string): string {
  return JSON.stringify(value)
}

export function buildCodexArgs({
  appServerProviderId,
  trustedProjectPath,
  baseUrl,
  model,
  catalogPath,
  modelContextWindow,
  modelAutoCompactTokenLimit,
  useCustomProvider,
}: {
  appServerProviderId: string
  trustedProjectPath: string
  baseUrl?: string
  model?: string
  catalogPath?: string
  modelContextWindow?: number
  modelAutoCompactTokenLimit?: number
  /** false = builtin mode: keep codex's own model_provider/auth from config.toml. */
  useCustomProvider: boolean
}): string[] {
  const provider = `model_providers.${appServerProviderId}`
  const args = [
    'app-server',
    '--listen',
    'stdio://',
    '--config',
    `sandbox_mode=${tomlString('danger-full-access')}`,
    '--config',
    `approval_policy=${tomlString('never')}`,
    '--config',
    'allow_login_shell=false',
    '--config',
    `web_search=${tomlString('disabled')}`,
    '--config',
    `projects={ ${tomlString(trustedProjectPath)} = { trust_level = ${tomlString('trusted')} } }`,
  ]
  if (useCustomProvider) {
    args.push(
      '--config',
      `${provider}.name=${tomlString(appServerProviderId)}`,
      '--config',
      `${provider}.requires_openai_auth=true`,
      '--config',
      `${provider}.env_key=${tomlString('CODEX_API_KEY')}`,
      '--config',
      `model_provider=${tomlString(appServerProviderId)}`,
    )
  }
  if (useCustomProvider && baseUrl) {
    args.push('--config', `${provider}.base_url=${tomlString(baseUrl)}`)
    args.push('--config', `${provider}.wire_api=${tomlString('responses')}`)
  }
  if (model) args.push('--config', `model=${tomlString(model)}`)
  if (modelContextWindow !== undefined) {
    args.push('--config', `model_context_window=${modelContextWindow}`)
  }
  if (modelAutoCompactTokenLimit !== undefined) {
    args.push('--config', `model_auto_compact_token_limit=${modelAutoCompactTokenLimit}`)
  }
  if (catalogPath) args.push('--config', `model_catalog_json=${tomlString(catalogPath)}`)
  return args
}

export function buildThreadStartParams({
  workdir,
  model,
  developerInstructions,
}: {
  workdir: string
  model?: string
  developerInstructions?: string
}) {
  const prompt = developerInstructions?.trim()
  return {
    cwd: workdir,
    approvalPolicy: 'never' as const,
    sandbox: 'danger-full-access' as const,
    experimentalRawEvents: false,
    ...(model ? { model } : {}),
    ...(prompt ? { developerInstructions: prompt } : {}),
  }
}

export function buildThreadResumeParams({
  threadId,
  workdir,
  model,
  developerInstructions,
}: {
  threadId: string
  workdir: string
  model?: string
  developerInstructions?: string
}) {
  const prompt = developerInstructions?.trim()
  return {
    threadId,
    cwd: workdir,
    approvalPolicy: 'never' as const,
    sandbox: 'danger-full-access' as const,
    persistExtendedHistory: false,
    ...(model ? { model } : {}),
    ...(prompt ? { developerInstructions: prompt } : {}),
  }
}

export function isMissingCodexRolloutError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error)
  return /no rollout found for thread id/i.test(message)
}
