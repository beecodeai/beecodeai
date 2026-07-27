import { describe, expect, it } from 'vitest'
import { resolvePiModel } from '../../../src/runtime/pi/config'

describe('Pi daemon-safe configuration', () => {
  it('maps OpenAI-compatible DeepSeek credentials without loading the Pi SDK', () => {
    expect(
      resolvePiModel({
        OPENAI_API_KEY: 'sk',
        OPENAI_BASE_URL: 'https://provider.test/v1',
        OPENAI_MODEL: 'deepseek-v4-pro[1m]',
      }),
    ).toEqual({
      provider: 'deepseek',
      modelId: 'deepseek-v4-pro',
      extraEnv: {
        DEEPSEEK_API_KEY: 'sk',
        DEEPSEEK_BASE_URL: 'https://provider.test/v1',
      },
    })
  })

  it('maps Anthropic and OpenAI protocol families explicitly', () => {
    expect(
      resolvePiModel({
        ANTHROPIC_AUTH_TOKEN: 'ak',
        ANTHROPIC_BASE_URL: 'https://anthropic.test',
        ANTHROPIC_MODEL: 'claude-opus-4-8',
      }),
    ).toMatchObject({ provider: 'anthropic', modelId: 'claude-opus-4-8' })
    expect(
      resolvePiModel({
        OPENAI_API_KEY: 'ok',
        OPENAI_BASE_URL: 'https://openai.test/v1',
        OPENAI_MODEL: 'gpt-5',
      }),
    ).toMatchObject({ provider: 'openai', modelId: 'gpt-5' })
  })

  it('rejects incomplete or absent provider materialization', () => {
    expect(() => resolvePiModel({})).toThrow('No supported provider')
    expect(() => resolvePiModel({ OPENAI_API_KEY: 'sk', OPENAI_MODEL: 'gpt-5' })).toThrow(
      'OPENAI_BASE_URL is required',
    )
  })
})
