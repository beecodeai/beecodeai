import { parseModelWithContextWindow } from '../../services/model-utils'
import { extractSemver } from '../version-utils'

export interface ResolvedPiModel {
  provider: string
  modelId: string
  /** 模型名 [suffix] 声明的上下文窗口；未声明时为 undefined，由 Pi 自身默认值决定。 */
  contextWindow?: number
  extraEnv: Record<string, string>
}

/** Pure daemon-safe Pi provider/model resolution; it does not load the Pi SDK adapter. */
export function resolvePiModel(env: Record<string, string>): ResolvedPiModel {
  const isDeepseekModel = (id: string) => id.toLowerCase().includes('deepseek')

  if (env.ANTHROPIC_AUTH_TOKEN) {
    const modelRaw = env.ANTHROPIC_MODEL
    if (!modelRaw) throw new Error('ANTHROPIC_AUTH_TOKEN is set but ANTHROPIC_MODEL is missing')
    if (!env.ANTHROPIC_BASE_URL?.trim()) throw new Error('ANTHROPIC_BASE_URL is required')
    const parsed = parseModelWithContextWindow(modelRaw)
    const modelId = parsed?.clean ?? modelRaw
    // Pi 对 contextWindow <= 0 直接报错，解析出 0 的非法后缀按未声明处理。
    const contextWindow =
      parsed?.contextWindow !== undefined && parsed.contextWindow > 0
        ? parsed.contextWindow
        : undefined
    if (isDeepseekModel(modelId)) {
      return {
        provider: 'deepseek',
        modelId,
        ...(contextWindow === undefined ? {} : { contextWindow }),
        extraEnv: {
          DEEPSEEK_API_KEY: env.ANTHROPIC_AUTH_TOKEN,
          DEEPSEEK_BASE_URL: env.ANTHROPIC_BASE_URL,
        },
      }
    }
    return {
      provider: 'anthropic',
      modelId,
      ...(contextWindow === undefined ? {} : { contextWindow }),
      extraEnv: {
        ANTHROPIC_API_KEY: env.ANTHROPIC_AUTH_TOKEN,
        ANTHROPIC_BASE_URL: env.ANTHROPIC_BASE_URL,
      },
    }
  }

  if (env.OPENAI_API_KEY) {
    const modelRaw = env.OPENAI_MODEL
    if (!modelRaw) throw new Error('OPENAI_API_KEY is set but OPENAI_MODEL is missing')
    if (!env.OPENAI_BASE_URL?.trim()) throw new Error('OPENAI_BASE_URL is required')
    const parsed = parseModelWithContextWindow(modelRaw)
    const modelId = parsed?.clean ?? modelRaw
    // Pi 对 contextWindow <= 0 直接报错，解析出 0 的非法后缀按未声明处理。
    const contextWindow =
      parsed?.contextWindow !== undefined && parsed.contextWindow > 0
        ? parsed.contextWindow
        : undefined
    if (isDeepseekModel(modelId)) {
      return {
        provider: 'deepseek',
        modelId,
        ...(contextWindow === undefined ? {} : { contextWindow }),
        extraEnv: {
          DEEPSEEK_API_KEY: env.OPENAI_API_KEY,
          DEEPSEEK_BASE_URL: env.OPENAI_BASE_URL,
        },
      }
    }
    return {
      provider: 'openai',
      modelId,
      ...(contextWindow === undefined ? {} : { contextWindow }),
      extraEnv: {
        OPENAI_API_KEY: env.OPENAI_API_KEY,
        OPENAI_BASE_URL: env.OPENAI_BASE_URL,
      },
    }
  }

  throw new Error('No supported provider API key found. Set ANTHROPIC_AUTH_TOKEN or OPENAI_API_KEY')
}

/** DeepSeek 官方端点：只有这个主机名才默认 1M，第三方代理保持 Pi 自己的 128K 默认。 */
export function isOfficialDeepSeekBaseUrl(baseUrl: string | null | undefined): boolean {
  if (!baseUrl) return false
  try {
    return new URL(baseUrl).hostname === 'api.deepseek.com'
  } catch {
    return false
  }
}

/**
 * Pi + 官方 DeepSeek、模型名没有 [..] 窗口后缀时，用 1M 作为压缩和会话窗口基准。
 * 网关改写后的地址不能用来判断，调用方要传原始 baseUrl。
 */
export function resolvePiContextWindow(input: {
  modelId: string
  baseUrl?: string | null
}): number | undefined {
  if (!input.modelId.toLowerCase().includes('deepseek')) return undefined
  return isOfficialDeepSeekBaseUrl(input.baseUrl) ? 1_000_000 : undefined
}

export async function getPiVersion(): Promise<string | undefined> {
  const { resolveExternalProduct } = await import('../external-product')
  return extractSemver((await resolveExternalProduct('pi'))?.version)
}
