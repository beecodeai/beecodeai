import { describe, expect, it } from 'vitest'
import { providerNameForUrls } from '@/pages/onboarding/provider-name'

function name(
  anthropicUrl: string | null,
  openaiUrl: string | null,
  modelId = 'deepseek-v4-flash',
  geminiUrl: string | null = null,
) {
  return providerNameForUrls({ anthropicUrl, openaiUrl, geminiUrl }, modelId)
}

describe('providerNameForUrls', () => {
  it('取接口地址的域名作为名字', () => {
    expect(name('https://api.deepseek.com/anthropic', null)).toBe('deepseek.com')
    expect(name('https://api.anthropic.com', null)).toBe('anthropic.com')
    expect(name(null, 'https://api.openai.com/v1')).toBe('openai.com')
  })

  it('去掉部署前缀，但 api.com 这类保留', () => {
    expect(name(null, 'https://open.bigmodel.cn/api/paas/v4')).toBe('bigmodel.cn')
    expect(name(null, 'https://www.example.co.uk/v1')).toBe('example.co.uk')
    expect(name('https://api.com', null)).toBe('api.com')
  })

  it('保留端口与其它主机名，内网地址也能区分', () => {
    expect(name(null, 'http://10.0.0.5:4000/v1')).toBe('10.0.0.5:4000')
    expect(name('https://ark.cn-beijing.volces.com/api/v3', null)).toBe('ark.cn-beijing.volces.com')
    expect(name('https://openrouter.ai/api/v1', null)).toBe('openrouter.ai')
  })

  it('有 Anthropic 地址时优先用它', () => {
    expect(name('https://api.deepseek.com/anthropic', 'https://api.openai.com/v1')).toBe(
      'deepseek.com',
    )
  })

  it('域名统一小写', () => {
    expect(name('https://API.DeepSeek.COM/anthropic', null)).toBe('deepseek.com')
  })

  it('没有地址时退回模型 ID', () => {
    expect(name(null, null, 'gpt-6.1-sol')).toBe('gpt-6.1-sol')
  })

  it('只有 Gemini 地址时取 Gemini 地址域名', () => {
    expect(name(null, null, 'gemini-2.5-flash', 'https://generativelanguage.googleapis.com')).toBe(
      'generativelanguage.googleapis.com',
    )
  })
})
