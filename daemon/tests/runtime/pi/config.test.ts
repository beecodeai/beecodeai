import { describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  resolveExternalProduct: vi.fn(),
}))

vi.mock('../../../src/runtime/external-product', () => ({
  resolveExternalProduct: mocks.resolveExternalProduct,
}))

import { getPiVersion, resolvePiModel } from '../../../src/runtime/pi/config'

describe('Pi daemon-safe configuration', () => {
  it('resolves the installed pi product via the login PATH probe', async () => {
    mocks.resolveExternalProduct.mockResolvedValueOnce({
      executable: '/usr/local/bin/pi',
      version: '0.84.4',
    })
    await expect(getPiVersion()).resolves.toBe('0.84.4')
    mocks.resolveExternalProduct.mockResolvedValueOnce(undefined)
    await expect(getPiVersion()).resolves.toBeUndefined()
  })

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
