/**
 * resolveCodeBuddyEnv 单元测试 — CodeBuddy provider env 解析
 *
 * 规则：CODEBUDDY_* > OPENAI_*。不 fallback ANTHROPIC_*（不同协议家族）。
 */

import { describe, expect, it } from 'vitest'
import { resolveCodeBuddyEnv } from '../../src/runtime/codebuddy/shared'

describe('resolveCodeBuddyEnv', () => {
  // ─── CODEBUDDY_* 直接使用 ────────────────────────────────────────────

  it('uses CODEBUDDY_* keys directly', () => {
    const result = resolveCodeBuddyEnv({
      CODEBUDDY_API_KEY: 'cb-key',
      CODEBUDDY_BASE_URL: 'https://cb.example.com/v1',
      CODEBUDDY_MODEL: 'cb-model',
    })
    expect(result.apiKey).toBe('cb-key')
    expect(result.baseUrl).toBe('https://cb.example.com/v1')
    expect(result.cleanModel).toBe('cb-model')
  })

  it('CODEBUDDY_* takes priority over OPENAI_*', () => {
    const result = resolveCodeBuddyEnv({
      CODEBUDDY_API_KEY: 'cb-key',
      CODEBUDDY_BASE_URL: 'https://cb.example.com/v1',
      CODEBUDDY_MODEL: 'cb-model',
      OPENAI_API_KEY: 'oa-key',
      OPENAI_BASE_URL: 'https://oa.example.com/v1',
      OPENAI_MODEL: 'oa-model',
    })
    expect(result.apiKey).toBe('cb-key')
    expect(result.baseUrl).toBe('https://cb.example.com/v1')
    expect(result.cleanModel).toBe('cb-model')
  })

  // ─── OPENAI_* fallback ────────────────────────────────────────────────

  it('falls back to OPENAI_* keys', () => {
    const result = resolveCodeBuddyEnv({
      OPENAI_API_KEY: 'oa-key',
      OPENAI_BASE_URL: 'https://api.deepseek.com/v1',
      OPENAI_MODEL: 'deepseek-v4-pro[1m]',
    })
    expect(result.apiKey).toBe('oa-key')
    expect(result.baseUrl).toBe('https://api.deepseek.com/v1')
    expect(result.cleanModel).toBe('deepseek-v4-pro') // [1m] stripped
  })

  // ─── 真实场景：dsv4pro-openai provider ────────────────────────────────

  it('resolves dsv4pro-openai provider correctly', () => {
    const result = resolveCodeBuddyEnv({
      OPENAI_BASE_URL: 'https://api.deepseek.com/v1',
      OPENAI_API_KEY: 'sk-test-ds-openai',
      OPENAI_MODEL: 'deepseek-v4-pro[1m]',
    })
    expect(result.apiKey).toBe('sk-test-ds-openai')
    expect(result.baseUrl).toBe('https://api.deepseek.com/v1')
    expect(result.cleanModel).toBe('deepseek-v4-pro')
  })

  // ─── 剥 [1m] 后缀 ─────────────────────────────────────────────────────

  it('strips [1m] suffix from OPENAI_MODEL', () => {
    const result = resolveCodeBuddyEnv({
      CODEBUDDY_API_KEY: 'cb-key',
      CODEBUDDY_BASE_URL: 'https://api.example.com/v1',
      CODEBUDDY_MODEL: 'mimo-v2.5-pro[1m]',
    })
    expect(result.cleanModel).toBe('mimo-v2.5-pro')
  })

  it('strips [128k] suffix from model', () => {
    const result = resolveCodeBuddyEnv({
      CODEBUDDY_API_KEY: 'cb-key',
      CODEBUDDY_BASE_URL: 'https://api.example.com/v1',
      CODEBUDDY_MODEL: 'deepseek-v4-pro[128k]',
    })
    expect(result.cleanModel).toBe('deepseek-v4-pro')
  })

  it('passes through model without suffix unchanged', () => {
    const result = resolveCodeBuddyEnv({
      CODEBUDDY_API_KEY: 'cb-key',
      CODEBUDDY_BASE_URL: 'https://api.example.com/v1',
      CODEBUDDY_MODEL: 'gpt-5.5',
    })
    expect(result.cleanModel).toBe('gpt-5.5')
  })

  // ─── 错误场景：缺配置 ─────────────────────────────────────────────────

  it('throws when no API key', () => {
    expect(() =>
      resolveCodeBuddyEnv({
        OPENAI_BASE_URL: 'https://api.example.com/v1',
        OPENAI_MODEL: 'my-model',
      }),
    ).toThrow(/CODEBUDDY_API_KEY.*OPENAI_API_KEY/)
  })

  it('throws when no base URL', () => {
    expect(() =>
      resolveCodeBuddyEnv({
        CODEBUDDY_API_KEY: 'cb-key',
        CODEBUDDY_MODEL: 'my-model',
      }),
    ).toThrow(/CODEBUDDY_BASE_URL.*OPENAI_BASE_URL/)
  })

  it('uses the Runtime default model when no model is configured', () => {
    expect(
      resolveCodeBuddyEnv({
        CODEBUDDY_API_KEY: 'cb-key',
        CODEBUDDY_BASE_URL: 'https://api.example.com/v1',
      }),
    ).toEqual({
      apiKey: 'cb-key',
      baseUrl: 'https://api.example.com/v1',
      cleanModel: '',
    })
  })

  // ─── Anthropic-only provider → 报类型不匹配 ───────────────────────────

  it('Anthropic-only provider fails with clear message (example-ds)', () => {
    expect(() =>
      resolveCodeBuddyEnv({
        ANTHROPIC_AUTH_TOKEN: 'sk-test-ds-openai',
        ANTHROPIC_BASE_URL: 'https://api.deepseek.com/anthropic',
        ANTHROPIC_MODEL: 'deepseek-v4-pro[1m]',
      }),
    ).toThrow(/Anthropic-compatible.*OpenAI-compatible/)
  })

  it('Anthropic-only (no key) also fails with clear message', () => {
    expect(() =>
      resolveCodeBuddyEnv({
        ANTHROPIC_AUTH_TOKEN: 'sk-xxx',
        ANTHROPIC_BASE_URL: 'https://api.deepseek.com/anthropic',
      }),
    ).toThrow(/Anthropic-compatible/)
  })

  // ─── 空白/trim ────────────────────────────────────────────────────────

  it('trims whitespace from values', () => {
    const result = resolveCodeBuddyEnv({
      CODEBUDDY_API_KEY: '  cb-key  ',
      CODEBUDDY_BASE_URL: '  https://api.example.com/v1  ',
      CODEBUDDY_MODEL: '  my-model  ',
    })
    expect(result.apiKey).toBe('cb-key')
    expect(result.baseUrl).toBe('https://api.example.com/v1')
    expect(result.cleanModel).toBe('my-model')
  })

  it('empty string values are treated as missing', () => {
    expect(() =>
      resolveCodeBuddyEnv({
        CODEBUDDY_API_KEY: '',
        OPENAI_API_KEY: '',
        CODEBUDDY_BASE_URL: 'https://api.example.com/v1',
        CODEBUDDY_MODEL: 'my-model',
      }),
    ).toThrow(/CODEBUDDY_API_KEY/)
  })
})
