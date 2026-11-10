/**
 * 自动重置默认关闭（产品决策）：Agent 主动重置取代「压缩 N 次后强制重置」。
 * 阈值常量保留；开关只认显式环境变量 '1'。
 */
import { describe, expect, it } from 'vitest'
import {
  AUTOMATIC_CONTEXT_RESET_ENV,
  CONTEXT_RESET_THRESHOLD,
  isAutomaticContextResetEnabled,
} from '../../src/session/context-reset'

describe('自动上下文重置开关', () => {
  it('默认关闭，阈值常量保留', () => {
    expect(isAutomaticContextResetEnabled({})).toBe(false)
    expect(CONTEXT_RESET_THRESHOLD).toBe(2)
  })

  it('只有显式设为 1 才启用', () => {
    expect(isAutomaticContextResetEnabled({ [AUTOMATIC_CONTEXT_RESET_ENV]: '1' })).toBe(true)
    expect(isAutomaticContextResetEnabled({ [AUTOMATIC_CONTEXT_RESET_ENV]: '0' })).toBe(false)
    expect(isAutomaticContextResetEnabled({ [AUTOMATIC_CONTEXT_RESET_ENV]: 'true' })).toBe(false)
  })
})
