/**
 * 官方模型 Provider 端点判定（daemon 侧共用）。
 *
 * 判定用 Model Provider 的原始 Base URL（WorkerStartConfig.originalBaseUrl，即改写为
 * 观测网关前的 provider 地址），不用模型名去猜；与 DeepSeek Harness 的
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

export function isBailianWorkspaceBaseURL(baseURL: string | null | undefined): boolean {
  return officialHost(baseURL)?.endsWith('.maas.aliyuncs.com') === true
}
