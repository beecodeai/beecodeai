import { describe, expect, it } from 'vitest'
import {
  ContentFilterRecovery,
  isOpenCodeContentFilterError,
} from '../../../../src/runtime/shared/content-filter'

describe('ContentFilterRecovery', () => {
  it('每 turn 一次：第一次 shouldContinue，markContinued 后不再 continue', () => {
    const recovery = new ContentFilterRecovery()
    recovery.resetTurn()
    expect(recovery.shouldContinue()).toBe(true)
    recovery.markContinued()
    expect(recovery.shouldContinue()).toBe(false)
  })

  it('markContinued 登记待吞 idle；consumeStaleIdle 只吞一次', () => {
    const recovery = new ContentFilterRecovery()
    recovery.resetTurn()
    recovery.markContinued()
    expect(recovery.consumeStaleIdle()).toBe(true)
    expect(recovery.consumeStaleIdle()).toBe(false)
  })

  it('真实产出 clearPending 后不再吞 idle', () => {
    const recovery = new ContentFilterRecovery()
    recovery.resetTurn()
    recovery.markContinued()
    recovery.clearPending()
    expect(recovery.consumeStaleIdle()).toBe(false)
  })

  it('resetTurn 重置配额与待吞 idle', () => {
    const recovery = new ContentFilterRecovery()
    recovery.markContinued()
    recovery.resetTurn()
    expect(recovery.shouldContinue()).toBe(true)
    expect(recovery.consumeStaleIdle()).toBe(false)
  })
})

describe('isOpenCodeContentFilterError', () => {
  it('识别 name=ContentFilterError，其它返回 false', () => {
    expect(isOpenCodeContentFilterError({ name: 'ContentFilterError' })).toBe(true)
    expect(isOpenCodeContentFilterError({ name: 'OtherError' })).toBe(false)
    expect(isOpenCodeContentFilterError(null)).toBe(false)
    expect(isOpenCodeContentFilterError('x')).toBe(false)
  })
})
