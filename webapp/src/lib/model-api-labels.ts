import type { ModelApi } from '@/lib/schemas/provider-api'

const MODEL_API_LABELS: Record<ModelApi, string> = {
  'anthropic.messages': 'Anthropic Messages',
  'openai.chat': 'OpenAI Chat Completions',
  'openai.responses': 'OpenAI Responses',
}

export function formatModelApi(api: ModelApi): string {
  return MODEL_API_LABELS[api]
}
