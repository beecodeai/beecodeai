/**
 * opencode-server 单元测试 — buildOpencodeProviders
 *
 * 验证 Anthropic 优先、OpenAI fallback、双缺跳过、[1m] 剥离、format 切换。
 */
import { describe, expect, it } from 'vitest'
import type { ModelProviderRow } from '../../src/db/model-providers'
import { buildOpencodeProviders } from '../../src/services/opencode-server'

function makeProvider(overrides: Partial<ModelProviderRow> = {}): ModelProviderRow {
  return {
    id: 'test-provider',
    env: {},
    order: null,
    created_at: 0,
    updated_at: 0,
    ...overrides,
  }
}

describe('buildOpencodeProviders', () => {
  // ── Anthropic 优先 ──
  it('Anthropic 配置完整 → format=anthropic, modelID 剥离 [1m]', () => {
    const pid = 'mimo'
    const result = buildOpencodeProviders(
      [
        makeProvider({
          id: pid,
          env: {
            ANTHROPIC_AUTH_TOKEN: 'sk-anthro',
            ANTHROPIC_BASE_URL: 'https://api.mimo.ai/anthropic',
            ANTHROPIC_MODEL: 'mimo-v2.5-pro[1m]',
          },
        }),
      ],
      new Set([pid]),
    )

    expect(result).toHaveLength(1)
    expect(result[0]).toEqual({
      providerId: pid,
      apiKey: 'sk-anthro',
      baseURL: 'https://api.mimo.ai/anthropic',
      modelID: 'mimo-v2.5-pro',
      format: 'anthropic',
    })
  })

  it('Anthropic 无 baseURL → 使用默认值', () => {
    const pid = 'default'
    const result = buildOpencodeProviders(
      [
        makeProvider({
          id: pid,
          env: {
            ANTHROPIC_AUTH_TOKEN: 'sk-test',
            ANTHROPIC_MODEL: 'model[1m]',
          },
        }),
      ],
      new Set([pid]),
    )

    expect(result).toHaveLength(1)
    expect(result[0].baseURL).toBe('https://api.anthropic.com')
  })

  // ── OpenAI fallback ──
  it('无 Anthropic，OpenAI 配置完整 → format=openai, modelID 剥离 [1m]', () => {
    const pid = 'openai-only'
    const result = buildOpencodeProviders(
      [
        makeProvider({
          id: pid,
          env: {
            OPENAI_API_KEY: 'sk-openai',
            OPENAI_BASE_URL: 'https://api.openai.com/v1',
            OPENAI_MODEL: 'gpt-5.5[128k]',
          },
        }),
      ],
      new Set([pid]),
    )

    expect(result).toHaveLength(1)
    expect(result[0]).toEqual({
      providerId: pid,
      apiKey: 'sk-openai',
      baseURL: 'https://api.openai.com/v1',
      modelID: 'gpt-5.5',
      format: 'openai',
    })
  })

  it('OpenAI fallback 无 baseURL → 使用默认 https://api.openai.com/v1', () => {
    const pid = 'no-url'
    const result = buildOpencodeProviders(
      [
        makeProvider({
          id: pid,
          env: {
            OPENAI_API_KEY: 'sk-openai',
            OPENAI_MODEL: 'model',
          },
        }),
      ],
      new Set([pid]),
    )

    expect(result).toHaveLength(1)
    expect(result[0].baseURL).toBe('https://api.openai.com/v1')
  })

  // ── 双缺跳过 ──
  it('两套配置都没有 → 跳过', () => {
    const pid = 'empty'
    const result = buildOpencodeProviders(
      [
        makeProvider({
          id: pid,
          env: { SOME_OTHER_KEY: 'value' },
        }),
      ],
      new Set([pid]),
    )

    expect(result).toHaveLength(0)
  })

  it('只有 AUTH_TOKEN 没有 MODEL → 跳过', () => {
    const pid = 'no-model'
    const result = buildOpencodeProviders(
      [
        makeProvider({
          id: pid,
          env: { ANTHROPIC_AUTH_TOKEN: 'sk-test' },
        }),
      ],
      new Set([pid]),
    )

    expect(result).toHaveLength(0)
  })

  // ── 优先级 ──
  it('Anthropic 优先：两套都有 → 只用 Anthropic', () => {
    const pid = 'both'
    const result = buildOpencodeProviders(
      [
        makeProvider({
          id: pid,
          env: {
            ANTHROPIC_AUTH_TOKEN: 'anthro-key',
            ANTHROPIC_BASE_URL: 'https://anthro.example.com',
            ANTHROPIC_MODEL: 'anthro-model[1m]',
            OPENAI_API_KEY: 'openai-key',
            OPENAI_BASE_URL: 'https://openai.example.com/v1',
            OPENAI_MODEL: 'openai-model',
          },
        }),
      ],
      new Set([pid]),
    )

    expect(result).toHaveLength(1)
    expect(result[0].format).toBe('anthropic')
    expect(result[0].modelID).toBe('anthro-model')
    expect(result[0].apiKey).toBe('anthro-key')
  })

  // ── 过滤非 opencode agent ──
  it('非 opencode agent 的 provider → 跳过', () => {
    const result = buildOpencodeProviders(
      [
        makeProvider({
          id: 'not-opencode',
          env: {
            ANTHROPIC_AUTH_TOKEN: 'sk-test',
            ANTHROPIC_MODEL: 'model[1m]',
            ANTHROPIC_BASE_URL: 'https://example.com',
          },
        }),
      ],
      new Set<string>(), // 空集合 → 没有 agent 用此 provider
    )

    expect(result).toHaveLength(0)
  })

  // ── 多 provider 混合 ──
  it('多个 provider 混合 → 正确分类', () => {
    const pid1 = 'anthro'
    const pid2 = 'openai'
    const pid3 = 'empty'
    const result = buildOpencodeProviders(
      [
        makeProvider({
          id: pid1,
          env: {
            ANTHROPIC_AUTH_TOKEN: 'sk-a',
            ANTHROPIC_BASE_URL: 'https://a.example.com',
            ANTHROPIC_MODEL: 'a-model[128k]',
          },
        }),
        makeProvider({
          id: pid2,
          env: {
            OPENAI_API_KEY: 'sk-o',
            OPENAI_BASE_URL: 'https://o.example.com/v1',
            OPENAI_MODEL: 'o-model',
          },
        }),
        makeProvider({ id: pid3, env: {} }),
      ],
      new Set([pid1, pid2, pid3]),
    )

    expect(result).toHaveLength(2)
    expect(result[0].format).toBe('anthropic')
    expect(result[1].format).toBe('openai')
  })

  // ── [1m] 剥离 ──
  it('[128k] 后缀 → 剥离正确', () => {
    const pid = 'ds'
    const result = buildOpencodeProviders(
      [
        makeProvider({
          id: pid,
          env: {
            ANTHROPIC_AUTH_TOKEN: 'sk-test',
            ANTHROPIC_BASE_URL: 'https://api.example.com',
            ANTHROPIC_MODEL: 'deepseek-v4-pro[128k]',
          },
        }),
      ],
      new Set([pid]),
    )

    expect(result[0].modelID).toBe('deepseek-v4-pro')
  })

  // ── baseURL/apiKey 首尾空格防御（运行时读取层 trim）──
  it('anthropic: trim baseURL/apiKey 首尾空格', () => {
    const pid = 'mimo'
    const result = buildOpencodeProviders(
      [
        makeProvider({
          id: pid,
          env: {
            ANTHROPIC_AUTH_TOKEN: ' sk-anthro ',
            ANTHROPIC_BASE_URL: ' https://api.mimo.ai/anthropic ',
            ANTHROPIC_MODEL: 'mimo-v2.5-pro[1m]',
          },
        }),
      ],
      new Set([pid]),
    )
    expect(result[0].apiKey).toBe('sk-anthro')
    expect(result[0].baseURL).toBe('https://api.mimo.ai/anthropic')
  })

  it('openai: trim baseURL/apiKey 首尾空格', () => {
    const pid = 'openai'
    const result = buildOpencodeProviders(
      [
        makeProvider({
          id: pid,
          env: {
            OPENAI_API_KEY: ' sk-openai ',
            OPENAI_BASE_URL: ' https://api.openai.com/v1 ',
            OPENAI_MODEL: 'gpt-5.5',
          },
        }),
      ],
      new Set([pid]),
    )
    expect(result[0].apiKey).toBe('sk-openai')
    expect(result[0].baseURL).toBe('https://api.openai.com/v1')
  })
})
