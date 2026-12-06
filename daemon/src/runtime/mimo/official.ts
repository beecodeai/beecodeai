/**
 * MiMo 官方端点判定与接口协议推荐。
 *
 * 官方判定用 Model Provider 的原始 Base URL（WorkerStartConfig.originalBaseUrl，
 * 即改写为观测网关前的 provider 地址），不用模型名去猜；与 DeepSeek Harness 的
 * isOfficialDeepSeekMessagesBaseURL(provider.originalBaseURL) 同一链路。
 */

import { isOfficialMimoBaseURL } from '../shared/official-provider'

export { isOfficialMimoBaseURL }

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
