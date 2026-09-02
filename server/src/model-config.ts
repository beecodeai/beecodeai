import { z } from 'zod'

export const MODEL_APIS = ['anthropic.messages', 'openai.chat', 'openai.responses'] as const

export const ModelApiSchema = z.enum(MODEL_APIS)
export type ModelApi = z.infer<typeof ModelApiSchema>

export interface ModelProviderCapabilities {
  anthropicUrl: string | null
  openaiUrl: string | null
  isSupportResponsesApi: boolean
}

export function providerModelApis(provider: ModelProviderCapabilities): ModelApi[] {
  const result: ModelApi[] = []
  if (provider.anthropicUrl) result.push('anthropic.messages')
  if (provider.openaiUrl) result.push('openai.chat')
  if (provider.openaiUrl && provider.isSupportResponsesApi) result.push('openai.responses')
  return result
}
