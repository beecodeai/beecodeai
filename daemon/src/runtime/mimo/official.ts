/**
 * MiMo 官方端点判定与接口协议推荐。
 *
 * 官方判定用 Model Provider 的原始 Base URL（WorkerStartConfig.originalBaseUrl，
 * 即改写为观测网关前的 provider 地址），不用模型名去猜；与 DeepSeek Harness 的
 * isOfficialDeepSeekMessagesBaseURL(provider.originalBaseURL) 同一链路。
 */

const OFFICIAL_MIMO_APEX_HOST = 'xiaomimimo.com'
const OFFICIAL_MIMO_HOST_SUFFIX = '.xiaomimimo.com'

function officialHost(baseURL: string | null | undefined): string | undefined {
  if (!baseURL) return undefined
  try {
    const url = new URL(baseURL)
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return undefined
    return url.hostname.toLowerCase()
  } catch {
    return undefined
  }
}

/**
 * Model Provider 的 Base URL 是否指向 MiMo 官方端点。
 *
 * 官方域名 xiaomimimo.com，覆盖按量付费 api.xiaomimimo.com 与区域化
 * token-plan-*.xiaomimimo.com；带点后缀匹配不会命中 xiaomimimo.com.evil.com 等伪造域名。
 */
export function isOfficialMimoBaseURL(baseURL: string | null | undefined): boolean {
  const host = officialHost(baseURL)
  return (
    host !== undefined &&
    (host === OFFICIAL_MIMO_APEX_HOST || host.endsWith(OFFICIAL_MIMO_HOST_SUFFIX))
  )
}

/**
 * UI 推荐协议：官方 MiMo 且该 runtime 支持 OpenAI 兼容时为 openai.chat。
 *
 * 音频理解只能走 @ai-sdk/openai-compatible（@ai-sdk/anthropic 不支持音频），
 * 因此官方 MiMo Provider 推荐 OpenAI 协议；对齐 DeepSeek Harness 的
 * resolveRecommendedModelApi。
 */
export function resolveMimoRecommendedModelApi(
  supportedModelApis: readonly string[],
  openaiUrl: string | null | undefined,
): 'openai.chat' | null {
  return supportedModelApis.includes('openai.chat') && isOfficialMimoBaseURL(openaiUrl)
    ? 'openai.chat'
    : null
}
