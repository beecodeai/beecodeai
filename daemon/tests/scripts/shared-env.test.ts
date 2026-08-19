import { afterEach, describe, expect, it, vi } from 'vitest'

import { loadAcceptanceEnv } from '../../scripts/shared/env'

const COMPLETE_ENV = {
  ACCEPTANCE_ANTHROPIC_API_KEY: 'anthropic-key',
  ACCEPTANCE_ANTHROPIC_BASE_URL: 'https://anthropic.example/v1',
  ACCEPTANCE_ANTHROPIC_MODEL: 'anthropic-model',
  ACCEPTANCE_OPENAI_API_KEY: 'openai-key',
  ACCEPTANCE_OPENAI_BASE_URL: 'https://openai.example/v1',
  ACCEPTANCE_OPENAI_MODEL: 'openai-model',
  ACCEPTANCE_OPENAI_RESPONSE_API_KEY: 'response-key',
  ACCEPTANCE_OPENAI_RESPONSE_BASE_URL: 'https://response.example/v1',
  ACCEPTANCE_OPENAI_RESPONSE_MODEL: 'response-model',
}

afterEach(() => vi.unstubAllEnvs())

describe('standalone acceptance environment', () => {
  it('maps all provider settings from environment variables', () => {
    for (const [name, value] of Object.entries(COMPLETE_ENV)) vi.stubEnv(name, value)

    expect(loadAcceptanceEnv()).toEqual({
      anthropic: {
        id: 'acc-anthropic',
        env: {
          ANTHROPIC_AUTH_TOKEN: 'anthropic-key',
          ANTHROPIC_BASE_URL: 'https://anthropic.example/v1',
          ANTHROPIC_MODEL: 'anthropic-model',
          ANTHROPIC_DEFAULT_SONNET_MODEL: 'anthropic-model',
          ANTHROPIC_DEFAULT_HAIKU_MODEL: 'anthropic-model',
          ANTHROPIC_DEFAULT_OPUS_MODEL: 'anthropic-model',
        },
      },
      openai: {
        id: 'acc-openai',
        env: {
          OPENAI_API_KEY: 'openai-key',
          OPENAI_BASE_URL: 'https://openai.example/v1',
          OPENAI_MODEL: 'openai-model',
        },
      },
      response: {
        id: 'acc-response',
        env: {
          OPENAI_API_KEY: 'response-key',
          OPENAI_BASE_URL: 'https://response.example/v1',
          OPENAI_MODEL: 'response-model',
        },
      },
    })
  })

  it('fails closed when a provider Base URL or Model is missing', () => {
    for (const [name, value] of Object.entries(COMPLETE_ENV)) vi.stubEnv(name, value)
    vi.stubEnv('ACCEPTANCE_OPENAI_BASE_URL', '')

    expect(() => loadAcceptanceEnv()).toThrow(
      'Acceptance environment variable is missing: ACCEPTANCE_OPENAI_BASE_URL',
    )
  })
})
