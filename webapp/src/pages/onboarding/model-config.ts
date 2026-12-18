/**
 * 首跑用的模型协议与自检判断：协议名、地址归一、自检/探测结果取舍与失败文案、写模型配置。
 *
 * 只放纯判断与 RPC 写入；页面和表单视图共用同一份文案，避免同一失败两处各写一句。
 */
import type { ModelApi } from '@/lib/schemas/provider-api'
import type { AgentModelOptions } from '@/lib/schemas/runtime-api'
import type { getClient } from '@/services/agent-client'

export const DEEPSEEK_ANTHROPIC_URL = 'https://api.deepseek.com/anthropic'
export const DEEPSEEK_OPENAI_URL = 'https://api.deepseek.com'
export const GEMINI_API_URL = 'https://generativelanguage.googleapis.com'
/** DeepSeek 官方模型上下文 1M；[1m] 是产品对窗口的声明，各引擎据此统一使用。 */
export const DEEPSEEK_MODEL = 'deepseek-flash[1m]'

export const PROTOCOL_LABEL: Record<ModelApi, string> = {
  'anthropic.messages': 'Anthropic Messages',
  'openai.chat': 'OpenAI Chat Completions',
  'openai.responses': 'OpenAI Responses',
  'google.generative-ai': 'Google Gemini',
}

type SelfTestResult = {
  modelApi: ModelApi
  status: string
  error?: { httpStatus?: number }
}

export function selfTestFailureReason(results: readonly SelfTestResult[]): string {
  const status = results.find((result) => result.status !== 'success')?.error?.httpStatus
  return status === undefined
    ? '模型不可用，检查 API Key、地址与模型 ID'
    : '模型不可用（HTTP ' + status + '），检查 API Key 与地址'
}

function successfulAllowedApis(
  results: readonly SelfTestResult[],
  allowed: readonly ModelApi[],
): ModelApi[] {
  const succeeded = new Set(
    results.filter((result) => result.status === 'success').map((result) => result.modelApi),
  )
  return allowed.filter((api) => succeeded.has(api))
}

export function pickSuccessfulModelApi(
  results: readonly SelfTestResult[],
  allowed: readonly ModelApi[],
  preferred: ModelApi | null | undefined,
): ModelApi | null {
  const successful = successfulAllowedApis(results, allowed)
  if (successful.length === 0) return null
  if (preferred && successful.includes(preferred)) return preferred
  return successful[0]
}

export function probeFailureReason(label: string, code: string): string {
  if (code === 'AuthFailed') return label + ' 的 Key 不对，检查 Key 或地址'
  if (code === 'LoginExpired') return label + ' 的登录已过期，重新登录或配置 API Key'
  if (code === 'Network') return '连不上 ' + label + '，检查网络'
  if (code === 'ModelUnavailable') return '这个模型不可用，换一个'
  if (code === 'Timeout') return label + ' 检测超时，请重试'
  return label + ' 检测失败，请重试'
}

type ProviderUrls = {
  anthropicUrl: string | null
  openaiUrl: string | null
  geminiUrl: string | null
  isSupportResponsesApi: boolean
}

export function urlsFor(api: ModelApi, baseUrl: string | null): ProviderUrls {
  if (api === 'anthropic.messages') {
    return {
      anthropicUrl: baseUrl ?? 'https://api.anthropic.com',
      openaiUrl: null,
      geminiUrl: null,
      isSupportResponsesApi: false,
    }
  }
  if (api === 'google.generative-ai') {
    return {
      anthropicUrl: null,
      openaiUrl: null,
      geminiUrl: baseUrl ?? GEMINI_API_URL,
      isSupportResponsesApi: false,
    }
  }
  return {
    anthropicUrl: null,
    openaiUrl: baseUrl ?? 'https://api.openai.com/v1',
    geminiUrl: null,
    isSupportResponsesApi: api === 'openai.responses',
  }
}

export function defaultProtocol(tab: 'deepseek' | 'other', options: AgentModelOptions): ModelApi {
  if (tab === 'deepseek') {
    if (options.modelApis.includes('anthropic.messages')) return 'anthropic.messages'
    if (options.modelApis.includes('openai.chat')) return 'openai.chat'
    return 'openai.responses'
  }
  return options.defaultModelApi ?? options.modelApis[0] ?? 'openai.chat'
}

/** 写入模型配置：同名则合并模型列表，否则新建；返回 providerId。 */
export async function upsertProvider(
  client: NonNullable<ReturnType<typeof getClient>>,
  name: string,
  key: string,
  urls: ProviderUrls,
  model: string,
): Promise<number> {
  const existing = await client.modelProvider.list()
  const same = existing.find((provider) => provider.name === name)
  const payload = {
    name,
    apiKey: key,
    anthropicUrl: urls.anthropicUrl,
    openaiUrl: urls.openaiUrl,
    geminiUrl: urls.geminiUrl,
    isSupportResponsesApi: urls.isSupportResponsesApi,
    models: [{ id: model }],
  }
  if (same) {
    const merged = [
      ...new Map([...(same.models ?? []), { id: model }].map((item) => [item.id, item])).values(),
    ]
    await client.modelProvider.update({ id: same.id, ...payload, models: merged })
    return same.id
  }
  const created = await client.modelProvider.create(payload)
  return created.id
}
