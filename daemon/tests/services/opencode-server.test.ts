/**
 * opencode-server 单元测试 — buildOpencodeProviderFromEnv
 */

import { describe, expect, it } from 'vitest'
import { buildOpencodeProviderFromEnv } from '../../src/services/opencode-server'

describe('buildOpencodeProviderFromEnv', () => {
  it('Anthropic env → 返回单 provider 配置', () => {
    const result = buildOpencodeProviderFromEnv('p1', {
      ANTHROPIC_AUTH_TOKEN: 'sk-anthro',
      ANTHROPIC_BASE_URL: 'https://api.anthropic.example.com',
      ANTHROPIC_MODEL: 'mimo-v2.5-pro[1m]',
    })

    expect(result).toEqual({
      providerId: 'p1',
      apiKey: 'sk-anthro',
      baseURL: 'https://api.anthropic.example.com',
      modelID: 'mimo-v2.5-pro',
      format: 'anthropic',
    })
  })

  it('Anthropic 无 baseURL → 使用默认值', () => {
    const result = buildOpencodeProviderFromEnv('p2', {
      ANTHROPIC_AUTH_TOKEN: 'sk-test',
      ANTHROPIC_MODEL: 'model[1m]',
    })

    expect(result?.baseURL).toBe('https://api.anthropic.com')
  })

  it('OpenAI env → 返回单 provider 配置', () => {
    const result = buildOpencodeProviderFromEnv('p3', {
      OPENAI_API_KEY: 'sk-openai',
      OPENAI_BASE_URL: 'https://api.openai.example.com/v1',
      OPENAI_MODEL: 'gpt-5.5',
    })

    expect(result).toEqual({
      providerId: 'p3',
      apiKey: 'sk-openai',
      baseURL: 'https://api.openai.example.com/v1',
      modelID: 'gpt-5.5',
      format: 'openai',
    })
  })

  it('OpenAI 无 baseURL → 使用默认值', () => {
    const result = buildOpencodeProviderFromEnv('p4', {
      OPENAI_API_KEY: 'sk-openai',
      OPENAI_MODEL: 'model',
    })

    expect(result?.baseURL).toBe('https://api.openai.com/v1')
  })

  it('Anthropic 优先于 OpenAI', () => {
    const result = buildOpencodeProviderFromEnv('p5', {
      ANTHROPIC_AUTH_TOKEN: 'anthro-key',
      ANTHROPIC_MODEL: 'anthro-model[1m]',
      OPENAI_API_KEY: 'openai-key',
      OPENAI_MODEL: 'openai-model',
    })

    expect(result?.format).toBe('anthropic')
    expect(result?.modelID).toBe('anthro-model')
  })

  it('无有效 key → 返回 undefined', () => {
    const result = buildOpencodeProviderFromEnv('p6', {})
    expect(result).toBeUndefined()
  })

  it('只有 key 无 model → 返回 undefined', () => {
    const result = buildOpencodeProviderFromEnv('p7', { ANTHROPIC_AUTH_TOKEN: 'sk' })
    expect(result).toBeUndefined()
  })

  it('[128k] 后缀 → 剥离正确', () => {
    const result = buildOpencodeProviderFromEnv('p8', {
      ANTHROPIC_AUTH_TOKEN: 'sk',
      ANTHROPIC_BASE_URL: 'https://api.example.com',
      ANTHROPIC_MODEL: 'deepseek-v4-pro[128k]',
    })
    expect(result?.modelID).toBe('deepseek-v4-pro')
  })

  it('trim baseURL/apiKey 首尾空格', () => {
    const result = buildOpencodeProviderFromEnv('p9', {
      ANTHROPIC_AUTH_TOKEN: ' sk ',
      ANTHROPIC_BASE_URL: ' https://api.example.com ',
      ANTHROPIC_MODEL: 'model[1m]',
    })
    expect(result?.apiKey).toBe('sk')
    expect(result?.baseURL).toBe('https://api.example.com')
  })

  it('OpenAI trim baseURL/apiKey 首尾空格', () => {
    const result = buildOpencodeProviderFromEnv('p10', {
      OPENAI_API_KEY: ' sk-openai ',
      OPENAI_BASE_URL: ' https://api.openai.com/v1 ',
      OPENAI_MODEL: 'gpt-5.5',
    })
    expect(result?.apiKey).toBe('sk-openai')
    expect(result?.baseURL).toBe('https://api.openai.com/v1')
  })
})
