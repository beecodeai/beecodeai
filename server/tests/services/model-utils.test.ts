/**
 * model-utils 单元测试 — parseModelWithContextWindow + resolveProviderModelInfo
 */
import { describe, expect, it } from 'vitest'
import {
  parseModelWithContextWindow,
  resolveProviderModelInfo,
} from '../../src/services/model-utils'

describe('parseModelWithContextWindow', () => {
  it('[1m] 后缀 → 剥离并解析为 1000000', () => {
    const result = parseModelWithContextWindow('mimo-v2.5-pro[1m]')
    expect(result).toEqual({ clean: 'mimo-v2.5-pro', contextWindow: 1000000 })
  })

  it('[128k] 后缀 → 剥离并解析为 128000', () => {
    const result = parseModelWithContextWindow('deepseek-v4-pro[128k]')
    expect(result).toEqual({ clean: 'deepseek-v4-pro', contextWindow: 128000 })
  })

  it('[2.5m] 后缀 → 支持浮点数', () => {
    const result = parseModelWithContextWindow('model[2.5m]')
    expect(result).toEqual({ clean: 'model', contextWindow: 2500000 })
  })

  it('无后缀 → 原样返回，contextWindow undefined', () => {
    const result = parseModelWithContextWindow('gpt-5.5')
    expect(result).toEqual({ clean: 'gpt-5.5', contextWindow: undefined })
  })

  it('非法后缀 [abc] → 原样返回，contextWindow undefined', () => {
    const result = parseModelWithContextWindow('model[abc]')
    expect(result).toEqual({ clean: 'model[abc]', contextWindow: undefined })
  })

  it('仅有数字无单位 → 原样返回', () => {
    const result = parseModelWithContextWindow('model[123]')
    expect(result).toEqual({ clean: 'model[123]', contextWindow: undefined })
  })

  it('大小写单位 [128K] → 解析', () => {
    const result = parseModelWithContextWindow('model[128K]')
    expect(result).toEqual({ clean: 'model', contextWindow: 128000 })
  })

  it('[1M] 大写 M → 解析', () => {
    const result = parseModelWithContextWindow('model[1M]')
    expect(result).toEqual({ clean: 'model', contextWindow: 1000000 })
  })

  it('空字符串 → undefined', () => {
    const result = parseModelWithContextWindow('')
    expect(result).toBeUndefined()
  })

  it('undefined → undefined', () => {
    const result = parseModelWithContextWindow(undefined)
    expect(result).toBeUndefined()
  })
})

describe('resolveProviderModelInfo', () => {
  it('ANTHROPIC_AUTH_TOKEN 存在 → anthropic format', () => {
    const result = resolveProviderModelInfo({
      ANTHROPIC_AUTH_TOKEN: 'sk-test',
      ANTHROPIC_BASE_URL: 'https://provider.test/v1',
      ANTHROPIC_MODEL: 'mimo-v2.5-pro[1m]',
    })
    expect(result).toEqual({
      format: 'anthropic',
      modelID: 'mimo-v2.5-pro',
      parsed: { clean: 'mimo-v2.5-pro', contextWindow: 1000000 },
    })
  })

  it('ANTHROPIC_AUTH_TOKEN 存在但无 ANTHROPIC_MODEL → undefined', () => {
    const result = resolveProviderModelInfo({
      ANTHROPIC_AUTH_TOKEN: 'sk-test',
    })
    expect(result).toBeUndefined()
  })

  it('OPENAI_API_KEY 存在（无 ANTHROPIC） → openai format', () => {
    const result = resolveProviderModelInfo({
      OPENAI_API_KEY: 'sk-test',
      OPENAI_BASE_URL: 'https://provider.test/v1',
      OPENAI_MODEL: 'deepseek-v4-pro[128k]',
    })
    expect(result).toEqual({
      format: 'openai',
      modelID: 'deepseek-v4-pro',
      parsed: { clean: 'deepseek-v4-pro', contextWindow: 128000 },
    })
  })

  it('OPENAI_API_KEY 存在但无 OPENAI_MODEL → undefined', () => {
    const result = resolveProviderModelInfo({
      OPENAI_API_KEY: 'sk-test',
    })
    expect(result).toBeUndefined()
  })

  it('两者都不存在 → undefined', () => {
    const result = resolveProviderModelInfo({})
    expect(result).toBeUndefined()
  })

  it('ANTHROPIC 优先于 OPENAI：两者都存在 → anthropic', () => {
    const result = resolveProviderModelInfo({
      ANTHROPIC_AUTH_TOKEN: 'anthro-key',
      ANTHROPIC_BASE_URL: 'https://anthropic.test/v1',
      ANTHROPIC_MODEL: 'claude-model',
      OPENAI_API_KEY: 'openai-key',
      OPENAI_BASE_URL: 'https://openai.test/v1',
      OPENAI_MODEL: 'gpt-model',
    })
    expect(result?.format).toBe('anthropic')
    expect(result?.modelID).toBe('claude-model')
  })

  it('模型名无 [1m] 后缀 → clean = 原始名', () => {
    const result = resolveProviderModelInfo({
      OPENAI_API_KEY: 'sk-test',
      OPENAI_BASE_URL: 'https://provider.test/v1',
      OPENAI_MODEL: 'gpt-5.5',
    })
    expect(result?.format).toBe('openai')
    expect(result?.modelID).toBe('gpt-5.5')
  })
})
