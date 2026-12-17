import { parseModelWithContextWindow } from '../../services/model-utils'
import { resolveExternalProduct } from '../external-product'
import { stripRuntimeProviderEnv } from '../provider-env'
import { extractSemver } from '../version-utils'

export const ANTIGRAVITY_OFFICIAL_GEMINI_BASE_URL = 'https://generativelanguage.googleapis.com'
export const ANTIGRAVITY_EXECUTABLE = 'agy'
export const ANTIGRAVITY_CLI_ARGS = [
  'acp',
  '--dangerously-skip-permissions',
  '--disable-telemetry',
] as const

/** 产品启动的所有 agy 进程都带的环境：关闭后台自更新并剥离宿主 provider 变量。 */
export function antigravityBaseEnv(
  runtimeEnv: Readonly<Record<string, string>>,
): Record<string, string> {
  return { ...stripRuntimeProviderEnv(runtimeEnv), AGY_CLI_DISABLE_AUTO_UPDATE: 'true' }
}

export interface AntigravityEnvironmentPlan {
  env: Record<string, string>
  /** 仅自配 Gemini Provider 模式使用；内置模式由 CLI 自己的 Google 账号登录态决定。 */
  authMethod: 'gemini-api-key' | null
  /** 仅自配 Provider 模式：用户选的模型（可能是 family 或 family-effort slug）。 */
  modelId?: string
}

export function normalizeGeminiBaseUrl(raw: string | undefined): string {
  const trimmed = (raw ?? '').trim().replace(/\/+$/u, '')
  return trimmed || ANTIGRAVITY_OFFICIAL_GEMINI_BASE_URL
}

/**
 * 解析 ACP 会话要用到的进程环境与认证方式。
 * - 内置模式：providerEnv 为空，沿用 CLI 自己的 Google 账号登录。
 * - Gemini API Key 模式：把 GEMINI_API_KEY / GOOGLE_GEMINI_BASE_URL 交给 CLI，并显式走 authenticate。
 */
export function resolveAntigravityEnvironment(config: {
  runtimeEnv: Readonly<Record<string, string>>
  providerEnv?: Readonly<Record<string, string>>
  contextCompactionPercent?: number | null
}): AntigravityEnvironmentPlan {
  const env = antigravityBaseEnv(config.runtimeEnv)
  if (config.contextCompactionPercent != null)
    env.AGY_CLI_AUTO_COMPACT_OVERRIDE = `${config.contextCompactionPercent}%`
  const providerEnv = config.providerEnv ?? {}
  if (Object.keys(providerEnv).length === 0) return { env, authMethod: null }
  const apiKey = providerEnv.GEMINI_API_KEY?.trim()
  if (!apiKey) throw new Error('AntigravityRuntime: 自配 Gemini 模型缺少 GEMINI_API_KEY')
  env.GEMINI_API_KEY = apiKey
  env.GOOGLE_GEMINI_BASE_URL = normalizeGeminiBaseUrl(providerEnv.GOOGLE_GEMINI_BASE_URL)
  const rawModel = providerEnv.GEMINI_MODEL?.trim()
  return {
    env,
    authMethod: 'gemini-api-key',
    ...(rawModel ? { modelId: rawModel } : {}),
  }
}

export interface AntigravityModelSelection {
  family: string
  effort?: string
}

/**
 * 模型选择接受 family（gemini-4-hydrogen）或带 effort 后缀的 variant slug
 * （gemini-4-hydrogen-high，对应 session/new 的 availableModels）。显式 reasoningEffort 优先。
 */
export function parseAntigravityModelSelection(
  rawModelId: string,
  reasoningEffort?: string,
): AntigravityModelSelection {
  const trimmed = rawModelId.trim()
  const clean = parseModelWithContextWindow(trimmed)?.clean ?? trimmed
  const explicit = reasoningEffort?.trim() || undefined
  const variant = /^(.*)-(low|medium|high|xhigh|max)$/u.exec(clean)
  if (!variant) return { family: clean, ...(explicit ? { effort: explicit } : {}) }
  const effort = explicit ?? variant[2]
  return { family: variant[1], effort }
}

export async function getAntigravityVersion(): Promise<string | undefined> {
  const product = await resolveExternalProduct(ANTIGRAVITY_EXECUTABLE)
  return extractSemver(product?.version)
}
