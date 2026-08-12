/**
 * 单元测试 — mergeEnv()
 *
 * 验证 process.env + APP env 的合并逻辑：
 * 1. 不传 env 时，保留 process.env
 * 2. 传入 env 时，APP 值覆盖同名 key
 * 3. process.env 中的系统变量（如 PATH）始终被保留
 */

import { describe, expect, it } from 'vitest'
import { mergeEnv } from '../../src/env-utils'

describe('mergeEnv', () => {
  it('preserves process.env when no incoming env', () => {
    const result = mergeEnv()
    expect(result.PATH).toBe(process.env.PATH)
    expect(result.HOME).toBe(process.env.HOME)
  })

  it('merges incoming env and preserves system vars', () => {
    const result = mergeEnv({
      ANTHROPIC_AUTH_TOKEN: 'test-token',
      ANTHROPIC_BASE_URL: 'http://test',
    })
    expect(result.ANTHROPIC_AUTH_TOKEN).toBe('test-token')
    expect(result.ANTHROPIC_BASE_URL).toBe('http://test')
    expect(result.PATH).toBe(process.env.PATH)
  })

  it('overrides existing process.env key with incoming value', () => {
    const result = mergeEnv({ PATH: '/custom/path' })
    expect(result.PATH).toBe('/custom/path')
  })

  it('preserves process.env when incoming env is empty', () => {
    const result = mergeEnv({})
    expect(result.PATH).toBe(process.env.PATH)
  })
})
