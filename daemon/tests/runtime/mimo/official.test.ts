import { describe, expect, it } from 'vitest'
import {
  isOfficialMimoBaseURL,
  resolveMimoRecommendedModelApi,
} from '../../../src/runtime/mimo/official'

describe('MiMo official base URL', () => {
  it.each([
    ['https://api.xiaomimimo.com/v1', true],
    ['https://api.xiaomimimo.com/anthropic', true],
    ['https://api.xiaomimimo.com', true],
    ['https://token-plan-cn.xiaomimimo.com/v1', true],
    ['https://token-plan-eu.xiaomimimo.com/v1', true],
    ['https://xiaomimimo.com', true],
    ['https://API.XIAOMIMIMO.COM:443/v1/', true],
    ['https://xiaomimimo.com.evil.com/v1', false],
    ['https://evil-xiaomimimo.com/v1', false],
    ['https://api.xiaomimimo.com.cn/v1', false],
    ['https://api.deepseek.com/anthropic', false],
    ['http://127.0.0.1:39377/token/v1', false],
  ])('matches official MiMo endpoints for %s', (baseURL, expected) => {
    expect(isOfficialMimoBaseURL(baseURL)).toBe(expected)
  })

  it('does not treat missing or non-http URLs as official', () => {
    expect(isOfficialMimoBaseURL(undefined)).toBe(false)
    expect(isOfficialMimoBaseURL(null)).toBe(false)
    expect(isOfficialMimoBaseURL('')).toBe(false)
    expect(isOfficialMimoBaseURL('file:///etc/passwd')).toBe(false)
    expect(isOfficialMimoBaseURL('not a url')).toBe(false)
  })

  it('recommends openai.chat only for official MiMo on a supporting runtime', () => {
    expect(
      resolveMimoRecommendedModelApi(
        ['openai.chat', 'anthropic.messages'],
        'https://api.xiaomimimo.com/v1',
      ),
    ).toBe('openai.chat')
    expect(resolveMimoRecommendedModelApi(['openai.chat'], 'https://proxy.example/v1')).toBeNull()
    expect(
      resolveMimoRecommendedModelApi(['anthropic.messages'], 'https://api.xiaomimimo.com/v1'),
    ).toBeNull()
    expect(resolveMimoRecommendedModelApi(['openai.chat'], null)).toBeNull()
  })
})
