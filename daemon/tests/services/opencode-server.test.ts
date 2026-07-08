/**
 * opencode-server 单元测试 — buildOpencodeProviders, buildOpencodeProviderFromEnv,
 * deprecated pool no-ops
 */
import { describe, expect, it } from 'vitest'
import type { ModelProviderRow } from '../../src/db/model-providers'
import {
  buildOpencodeProviderFromEnv,
  buildOpencodeProviders,
  getOpencodeServerStatus,
  getOpencodeServerUrl,
  initOpencodeServer,
  restartOpencodeServer,
} from '../../src/services/opencode-server'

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

// ─── buildOpencodeProviders（保留，供兼容）────────────────────────────

describe('buildOpencodeProviders', () => {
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

  it('OpenAI fallback → format=openai', () => {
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

  it('Anthropic 优先：两套都有 → 只用 Anthropic', () => {
    const pid = 'both'
    const result = buildOpencodeProviders(
      [
        makeProvider({
          id: pid,
          env: {
            ANTHROPIC_AUTH_TOKEN: 'anthro-key',
            ANTHROPIC_MODEL: 'anthro-model[1m]',
            OPENAI_API_KEY: 'openai-key',
            OPENAI_MODEL: 'openai-model',
          },
        }),
      ],
      new Set([pid]),
    )

    expect(result).toHaveLength(1)
    expect(result[0].format).toBe('anthropic')
    expect(result[0].modelID).toBe('anthro-model')
  })

  it('两套都没有 → 跳过', () => {
    const result = buildOpencodeProviders(
      [makeProvider({ id: 'empty', env: { SOME_KEY: 'value' } })],
      new Set(['empty']),
    )
    expect(result).toHaveLength(0)
  })

  it('只有一个 KEY 没有 MODEL → 跳过', () => {
    const result = buildOpencodeProviders(
      [makeProvider({ id: 'no-model', env: { ANTHROPIC_AUTH_TOKEN: 'sk-test' } })],
      new Set(['no-model']),
    )
    expect(result).toHaveLength(0)
  })

  it('非 agent provider → 跳过', () => {
    const result = buildOpencodeProviders(
      [
        makeProvider({
          id: 'other',
          env: { ANTHROPIC_AUTH_TOKEN: 'sk', ANTHROPIC_MODEL: 'm[1m]' },
        }),
      ],
      new Set<string>(),
    )
    expect(result).toHaveLength(0)
  })

  it('多 provider 混合 → 正确分类', () => {
    const pid1 = 'anthro'
    const pid2 = 'openai'
    const result = buildOpencodeProviders(
      [
        makeProvider({ id: pid1, env: { ANTHROPIC_AUTH_TOKEN: 'a', ANTHROPIC_MODEL: 'am[128k]' } }),
        makeProvider({ id: pid2, env: { OPENAI_API_KEY: 'o', OPENAI_MODEL: 'om' } }),
      ],
      new Set([pid1, pid2]),
    )
    expect(result).toHaveLength(2)
    expect(result[0].format).toBe('anthropic')
    expect(result[1].format).toBe('openai')
  })

  it('baseURL/apiKey trim 首尾空格', () => {
    const result = buildOpencodeProviders(
      [
        makeProvider({
          id: 'trim',
          env: {
            ANTHROPIC_AUTH_TOKEN: ' sk ',
            ANTHROPIC_BASE_URL: ' https://api.example.com ',
            ANTHROPIC_MODEL: 'model[1m]',
          },
        }),
      ],
      new Set(['trim']),
    )
    expect(result[0].apiKey).toBe('sk')
    expect(result[0].baseURL).toBe('https://api.example.com')
  })
})

// ─── buildOpencodeProviderFromEnv（per-session 专用）────────────────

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

  it('无有效 key → 返回 undefined', () => {
    const result = buildOpencodeProviderFromEnv('p4', {})
    expect(result).toBeUndefined()
  })

  it('只有 key 无 model → 返回 undefined', () => {
    const result = buildOpencodeProviderFromEnv('p5', { ANTHROPIC_AUTH_TOKEN: 'sk' })
    expect(result).toBeUndefined()
  })

  it('trim 首尾空格', () => {
    const result = buildOpencodeProviderFromEnv('p6', {
      ANTHROPIC_AUTH_TOKEN: ' sk ',
      ANTHROPIC_BASE_URL: ' https://api.example.com ',
      ANTHROPIC_MODEL: 'model[1m]',
    })
    expect(result?.apiKey).toBe('sk')
    expect(result?.baseURL).toBe('https://api.example.com')
  })
})

// ─── deprecated pool no-ops ──────────────────────────────────────────

describe('deprecated pool no-ops', () => {
  it('getOpencodeServerStatus 返回 {}', () => {
    expect(getOpencodeServerStatus()).toEqual({})
  })

  it('restartOpencodeServer 是 no-op（不抛错）', async () => {
    await expect(restartOpencodeServer(new Map())).resolves.toBeUndefined()
  })

  it('getOpencodeServerUrl 抛错', async () => {
    await expect(getOpencodeServerUrl('opencode')).rejects.toThrow('removed')
  })

  it('initOpencodeServer 抛错', () => {
    expect(() => initOpencodeServer('opencode', [])).toThrow('removed')
  })
})
