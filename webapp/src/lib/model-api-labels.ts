import type { ModelApi } from '@/lib/schemas/provider-api'

const MODEL_API_LABELS: Record<ModelApi, string> = {
  'anthropic.messages': 'Anthropic Messages',
  'openai.chat': 'OpenAI Chat Completions',
  'openai.responses': 'OpenAI Responses',
  'google.generative-ai': 'Google Gemini',
}

export function formatModelApi(api: ModelApi): string {
  return MODEL_API_LABELS[api]
}
