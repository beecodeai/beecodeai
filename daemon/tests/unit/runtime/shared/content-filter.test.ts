import { describe, expect, it } from 'vitest'
import {
  ContentFilterRecovery,
  isContentFilterInfo,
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

  it('markStaleIdlePending 登记待吞 idle；consumeStaleIdle 只吞一次并允许下一次拦截', () => {
    const recovery = new ContentFilterRecovery()
    recovery.resetTurn()
    recovery.markConsumed()
    recovery.markStaleIdlePending()
    expect(recovery.isConsumed()).toBe(true)
    expect(recovery.consumeStaleIdle()).toBe(true)
    expect(recovery.isConsumed()).toBe(false)
    expect(recovery.consumeStaleIdle()).toBe(false)
  })

  it('真实产出 clearPending 后不再吞 idle、并允许处理下一次拦截', () => {
    const recovery = new ContentFilterRecovery()
    recovery.resetTurn()
    recovery.markConsumed()
    recovery.markStaleIdlePending()
    recovery.clearPending()
    expect(recovery.consumeStaleIdle()).toBe(false)
    expect(recovery.isConsumed()).toBe(false)
  })

  it('observeMessage 用 message id 界定新尝试：同 id 不清 consumed，新 id 清', () => {
    const recovery = new ContentFilterRecovery()
    recovery.resetTurn()
    expect(recovery.observeMessage('msg-a', true)).toBe(true)
    recovery.markConsumed()
    // 同一 id 的重复 message.updated 不视为新尝试
    recovery.observeMessage('msg-a', true)
    expect(recovery.isConsumed()).toBe(true)
    // 新 id 视为新尝试
    recovery.observeMessage('msg-b', true)
    expect(recovery.isConsumed()).toBe(false)
  })

  it('observeMessage 无 id 时不清 consumed', () => {
    const recovery = new ContentFilterRecovery()
    recovery.resetTurn()
    recovery.markConsumed()
    recovery.observeMessage(null, true)
    expect(recovery.isConsumed()).toBe(true)
  })

  it('resetTurn 重置配额、待吞 idle 与 consumed', () => {
    const recovery = new ContentFilterRecovery()
    recovery.markContinued()
    recovery.markStaleIdlePending()
    recovery.markConsumed()
    recovery.resetTurn()
    expect(recovery.shouldContinue()).toBe(true)
    expect(recovery.consumeStaleIdle()).toBe(false)
    expect(recovery.isConsumed()).toBe(false)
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

describe('isContentFilterInfo', () => {
  it('error.name=ContentFilterError 或 finish=content-filter 都算拦截', () => {
    expect(isContentFilterInfo({ error: { name: 'ContentFilterError' } })).toBe(true)
    expect(isContentFilterInfo({ finish: 'content-filter' })).toBe(true)
    expect(isContentFilterInfo({ finish: 'stop' })).toBe(false)
    expect(isContentFilterInfo(null)).toBe(false)
  })
})
