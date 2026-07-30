/**
 * Goose config 单元测试
 *
 * 验证 mapGooseProviderEnv 的 provider 映射逻辑。
 */

import { describe, expect, it } from 'vitest'
import { mapGooseProviderEnv } from '../../../src/runtime/goose/config'

describe('mapGooseProviderEnv', () => {
  it('Anthropic 路径：ANTHROPIC_AUTH_TOKEN → anthropic provider', () => {
    const result = mapGooseProviderEnv({
      ANTHROPIC_AUTH_TOKEN: 'sk-test',
      ANTHROPIC_MODEL: 'claude-sonnet-4-20250514',
      ANTHROPIC_BASE_URL: 'https://api.anthropic.com',
    })
    expect(result.provider).toBe('anthropic')
    expect(result.model).toBe('claude-sonnet-4-20250514')
    expect(result.env.ANTHROPIC_API_KEY).toBe('sk-test')
    expect(result.env.ANTHROPIC_HOST).toBe('https://api.anthropic.com')
  })

  it('OpenAI 路径：OPENAI_API_KEY → openai provider', () => {
    const result = mapGooseProviderEnv({
      OPENAI_API_KEY: 'sk-test',
      OPENAI_MODEL: 'gpt-4',
      OPENAI_BASE_URL: 'https://api.openai.com',
    })
    expect(result.provider).toBe('openai')
    expect(result.model).toBe('gpt-4')
    expect(result.env.OPENAI_API_KEY).toBe('sk-test')
    expect(result.env.OPENAI_HOST).toBe('https://api.openai.com')
  })

  it('缺少 ANTHROPIC_MODEL 时抛错', () => {
    expect(() =>
      mapGooseProviderEnv({
        ANTHROPIC_AUTH_TOKEN: 'sk-test',
        ANTHROPIC_BASE_URL: 'https://api.anthropic.com',
      }),
    ).toThrow('ANTHROPIC_MODEL is required')
  })

  it('缺少 OPENAI_BASE_URL 时抛错', () => {
    expect(() =>
      mapGooseProviderEnv({
        OPENAI_API_KEY: 'sk-test',
        OPENAI_MODEL: 'gpt-4',
      }),
    ).toThrow('OPENAI_BASE_URL is required')
  })

  it('无有效 provider 时抛错', () => {
    expect(() => mapGooseProviderEnv({})).toThrow('no valid provider config found')
  })

  it('解析带 context window 的 model 字符串', () => {
    const result = mapGooseProviderEnv({
      ANTHROPIC_AUTH_TOKEN: 'sk-test',
      ANTHROPIC_MODEL: 'claude-sonnet-4-20250514[200k]',
      ANTHROPIC_BASE_URL: 'https://api.anthropic.com',
    })
    expect(result.model).toBe('claude-sonnet-4-20250514')
  })
})
