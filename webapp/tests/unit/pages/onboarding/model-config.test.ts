import { describe, expect, it } from 'vitest'
import { GEMINI_API_URL, urlsFor } from '@/pages/onboarding/model-config'

describe('urlsFor', () => {
  it('maps google.generative-ai to geminiUrl', () => {
    expect(urlsFor('google.generative-ai', 'https://gemini.example/v1beta')).toEqual({
      anthropicUrl: null,
      openaiUrl: null,
      geminiUrl: 'https://gemini.example/v1beta',
      isSupportResponsesApi: false,
    })
    expect(urlsFor('google.generative-ai', null)).toEqual({
      anthropicUrl: null,
      openaiUrl: null,
      geminiUrl: GEMINI_API_URL,
      isSupportResponsesApi: false,
    })
  })

  it('clears geminiUrl for other protocols', () => {
    expect(urlsFor('anthropic.messages', null).geminiUrl).toBeNull()
    expect(urlsFor('openai.chat', null).geminiUrl).toBeNull()
    expect(urlsFor('openai.responses', null).geminiUrl).toBeNull()
  })
})
