/**
 * schemas/wire-inbound/model-provider.ts — env 首尾空格防御测试（API 入口层）
 *
 * 后端 API 层防御：parseInbound 时（zod parse）即 trim env value 与 id，
 * 避免带空格的输入进入业务/DB 层。与 db 层 sanitizeEnv 形成纵深防御。
 */
import { describe, expect, it } from 'vitest'
import {
  ProviderCreateParamsSchema,
  ProviderUpdateParamsSchema,
} from '../../src/schemas/wire-inbound/model-provider'

describe('provider schema env/id 首尾空格防御', () => {
  it('create: trim env value 首尾空格', () => {
    const parsed = ProviderCreateParamsSchema.parse({
      id: 'p1',
      env: {
        OPENAI_BASE_URL: '  https://api.xiaomimimo.com/v1  ',
        OPENAI_API_KEY: ' tp-key-xxx ',
        OPENAI_MODEL: ' mimo-v2.5-pro ',
      },
    })
    expect(parsed.env!.OPENAI_BASE_URL).toBe('https://api.xiaomimimo.com/v1')
    expect(parsed.env!.OPENAI_API_KEY).toBe('tp-key-xxx')
    expect(parsed.env!.OPENAI_MODEL).toBe('mimo-v2.5-pro')
  })

  it('create: trim id 首尾空格', () => {
    const parsed = ProviderCreateParamsSchema.parse({ id: ' p1 ' })
    expect(parsed.id).toBe('p1')
  })

  it('update: trim env value 首尾空格', () => {
    const parsed = ProviderUpdateParamsSchema.parse({
      id: 'p1',
      env: { ANTHROPIC_BASE_URL: ' https://api.anthropic.com ', ANTHROPIC_MODEL: ' glm-5 ' },
    })
    expect(parsed.env.ANTHROPIC_BASE_URL).toBe('https://api.anthropic.com')
    expect(parsed.env.ANTHROPIC_MODEL).toBe('glm-5')
  })

  it('空 id（trim 后为空）仍被 min(1) 拒绝', () => {
    expect(() => ProviderCreateParamsSchema.parse({ id: '   ' })).toThrow()
  })
})
