import { describe, expect, it } from 'vitest'
import { mapGooseProviderEnv as mapProviderEnv } from '../../src/runtime/goose/config'

describe('mapProviderEnv', () => {
  // ─── Anthropic path ─────────────────────────────────────────────────

  it('maps anthropic provider from ANTHROPIC_AUTH_TOKEN', () => {
    const result = mapProviderEnv({
      ANTHROPIC_AUTH_TOKEN: 'sk-ant-key',
      ANTHROPIC_BASE_URL: 'https://provider.test/v1',
      ANTHROPIC_MODEL: 'claude-sonnet-4-20250514',
    })
    expect(result.provider).toBe('anthropic')
    expect(result.model).toBe('claude-sonnet-4-20250514')
    expect(result.env.ANTHROPIC_API_KEY).toBe('sk-ant-key')
  })

  it('strips [1m] suffix from anthropic model', () => {
    const result = mapProviderEnv({
      ANTHROPIC_AUTH_TOKEN: 'sk-ant-key',
      ANTHROPIC_BASE_URL: 'https://provider.test/v1',
      ANTHROPIC_MODEL: 'mimo-v2.5-pro[1m]',
    })
    expect(result.model).toBe('mimo-v2.5-pro')
  })

  it('sets GOOSE_MAX_TOKENS for known high-output model families (glm-5)', () => {
    const result = mapProviderEnv({
      ANTHROPIC_AUTH_TOKEN: 'sk-ant-key',
      ANTHROPIC_BASE_URL: 'https://provider.test/v1',
      ANTHROPIC_MODEL: 'glm-5.3-flash[1m]',
    })
    expect(result.env.GOOSE_MAX_TOKENS).toBe('65536')
  })

  it('omits GOOSE_MAX_TOKENS for other models so catalog limits stay effective', () => {
    // Goose applies GOOSE_MAX_TOKENS before its per-model catalog limits; a
    // blanket value would send e.g. claude-3-haiku (4,096 max output) an
    // invalid max_tokens. Verified against goose 1.47.0 (task 43288).
    const result = mapProviderEnv({
      ANTHROPIC_AUTH_TOKEN: 'sk-ant-key',
      ANTHROPIC_BASE_URL: 'https://provider.test/v1',
      ANTHROPIC_MODEL: 'claude-3-haiku-20240307',
    })
    expect(result.env.GOOSE_MAX_TOKENS).toBeUndefined()
  })

  it('passes the parsed context window as GOOSE_CONTEXT_LIMIT', () => {
    const result = mapProviderEnv({
      ANTHROPIC_AUTH_TOKEN: 'sk-ant-key',
      ANTHROPIC_BASE_URL: 'https://provider.test/v1',
      ANTHROPIC_MODEL: 'glm-5.3-flash[1m]',
    })
    expect(result.env.GOOSE_CONTEXT_LIMIT).toBe('1000000')
  })

  it('omits GOOSE_CONTEXT_LIMIT when the model has no context suffix', () => {
    const result = mapProviderEnv({
      ANTHROPIC_AUTH_TOKEN: 'sk-ant-key',
      ANTHROPIC_BASE_URL: 'https://provider.test/v1',
      ANTHROPIC_MODEL: 'claude-sonnet-4-20250514',
    })
    expect(result.env.GOOSE_CONTEXT_LIMIT).toBeUndefined()
    expect(result.env.GOOSE_MAX_TOKENS).toBeUndefined()
  })

  it('includes ANTHROPIC_HOST when base URL is set', () => {
    const result = mapProviderEnv({
      ANTHROPIC_AUTH_TOKEN: 'sk-ant-key',
      ANTHROPIC_MODEL: 'claude-sonnet-4',
      ANTHROPIC_BASE_URL: 'https://custom.anthropic.com',
    })
    expect(result.env.ANTHROPIC_HOST).toBe('https://custom.anthropic.com')
  })

  it('throws when ANTHROPIC_MODEL is missing', () => {
    expect(() => mapProviderEnv({ ANTHROPIC_AUTH_TOKEN: 'sk-ant-key' })).toThrow(
      'ANTHROPIC_MODEL is required',
    )
  })

  // ─── OpenAI path ────────────────────────────────────────────────────

  it('maps openai provider from OPENAI_API_KEY', () => {
    const result = mapProviderEnv({
      OPENAI_API_KEY: 'sk-openai-key',
      OPENAI_BASE_URL: 'https://provider.test/v1',
      OPENAI_MODEL: 'gpt-4o',
    })
    expect(result.provider).toBe('openai')
    expect(result.model).toBe('gpt-4o')
    expect(result.env.OPENAI_API_KEY).toBe('sk-openai-key')
  })

  it('strips [128k] suffix from openai model', () => {
    const result = mapProviderEnv({
      OPENAI_API_KEY: 'sk-openai-key',
      OPENAI_BASE_URL: 'https://provider.test/v1',
      OPENAI_MODEL: 'deepseek-v4-pro[128k]',
    })
    expect(result.model).toBe('deepseek-v4-pro')
  })

  it('sets GOOSE_MAX_TOKENS and GOOSE_CONTEXT_LIMIT on the openai path', () => {
    const result = mapProviderEnv({
      OPENAI_API_KEY: 'sk-openai-key',
      OPENAI_BASE_URL: 'https://provider.test/v1',
      OPENAI_MODEL: 'glm-5.3-flash[128k]',
    })
    expect(result.env.GOOSE_MAX_TOKENS).toBe('65536')
    expect(result.env.GOOSE_CONTEXT_LIMIT).toBe('128000')
  })

  it('omits GOOSE_MAX_TOKENS on the openai path for models outside high-output families', () => {
    const result = mapProviderEnv({
      OPENAI_API_KEY: 'sk-openai-key',
      OPENAI_BASE_URL: 'https://provider.test/v1',
      OPENAI_MODEL: 'deepseek-v4-pro[128k]',
    })
    expect(result.env.GOOSE_MAX_TOKENS).toBeUndefined()
    expect(result.env.GOOSE_CONTEXT_LIMIT).toBe('128000')
  })

  it('includes OPENAI_HOST when base URL is set', () => {
    const result = mapProviderEnv({
      OPENAI_API_KEY: 'sk-openai-key',
      OPENAI_MODEL: 'gpt-4o',
      OPENAI_BASE_URL: 'https://api.openai.com/v1',
    })
    expect(result.env.OPENAI_HOST).toBe('https://api.openai.com')
  })

  it('removes only a terminal standard /v1 path from OPENAI_HOST', () => {
    expect(
      mapProviderEnv({
        OPENAI_API_KEY: 'key',
        OPENAI_MODEL: 'model',
        OPENAI_BASE_URL: 'https://provider.test/v1/',
      }).env.OPENAI_HOST,
    ).toBe('https://provider.test')
    expect(
      mapProviderEnv({
        OPENAI_API_KEY: 'key',
        OPENAI_MODEL: 'model',
        OPENAI_BASE_URL: 'https://provider.test/custom/v1-compatible',
      }).env.OPENAI_HOST,
    ).toBe('https://provider.test/custom/v1-compatible')
  })

  it('throws when OPENAI_MODEL is missing', () => {
    expect(() => mapProviderEnv({ OPENAI_API_KEY: 'sk-openai-key' })).toThrow(
      'OPENAI_MODEL is required',
    )
  })

  // ─── Edge cases ─────────────────────────────────────────────────────

  it('throws when no provider credentials are present', () => {
    expect(() => mapProviderEnv({})).toThrow('no valid provider config')
  })

  it('Anthropic path takes priority over OpenAI', () => {
    const result = mapProviderEnv({
      ANTHROPIC_AUTH_TOKEN: 'sk-ant-key',
      ANTHROPIC_BASE_URL: 'https://provider.test/v1',
      ANTHROPIC_MODEL: 'claude-sonnet-4',
      OPENAI_API_KEY: 'sk-openai-key',
      OPENAI_BASE_URL: 'https://provider.test/v1',
      OPENAI_MODEL: 'gpt-4o',
    })
    expect(result.provider).toBe('anthropic')
  })
})
