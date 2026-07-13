/**
 * 单元测试 — turn-executor (makeSinkEvents) (v4.3)
 *
 * makeSinkEvents 将 LongLivedSession 事件（onOutput/onTurnEnd/onDead）
 * 映射到 TurnSink 接口（onRuntimeOutput/onTerminal）。
 */

import type { SDKMessage } from '@anthropic-ai/claude-agent-sdk'
import { describe, expect, it, vi } from 'vitest'
import type { TurnSink } from '../../src/session/turn-executor'
import { makeSinkEvents } from '../../src/session/turn-executor'

function asssistantMsg(): SDKMessage {
  return {
    type: 'assistant',
    message: { content: [{ type: 'text', text: 'hi' }] },
  } as unknown as SDKMessage
}

function makeSink() {
  const onRuntimeOutput = vi.fn()
  const onTerminal = vi.fn()
  const sink: TurnSink = { onRuntimeOutput, onTerminal }
  return { sink, onRuntimeOutput, onTerminal }
}

describe('makeSinkEvents', () => {
  it('routes onOutput → sink.onRuntimeOutput', () => {
    const { sink, onRuntimeOutput } = makeSink()
    const ev = makeSinkEvents(sink)
    const msg = asssistantMsg()
    ev.onOutput?.({ raw: msg, normalized: [msg], rawContentType: 'sdk_message' })
    expect(onRuntimeOutput).toHaveBeenCalledWith({
      raw: msg,
      normalized: [msg],
      rawContentType: 'sdk_message',
    })
  })

  it('routes onTurnEnd(completed) → onTerminal(completed)', () => {
    const { sink, onTerminal } = makeSink()
    const ev = makeSinkEvents(sink)
    ev.onTurnEnd?.({ status: 'completed' })
    expect(onTerminal).toHaveBeenCalledWith({ status: 'completed' })
  })

  it('routes onTurnEnd(turn-error) → onTerminal(turn-error)', () => {
    const { sink, onTerminal } = makeSink()
    const ev = makeSinkEvents(sink)
    ev.onTurnEnd?.({ status: 'turn-error' })
    expect(onTerminal).toHaveBeenCalledWith({ status: 'turn-error' })
  })

  it('routes onDead(err) → onTerminal(error, error.message) with cause preserved', () => {
    const { sink, onTerminal } = makeSink()
    const ev = makeSinkEvents(sink)
    const err = new Error('boom')
    ev.onDead?.(err)
    expect(onTerminal).toHaveBeenCalledWith({
      status: 'error',
      error: { code: 'InternalError', message: 'boom' },
      cause: err,
    })
  })

  it('uses err.code when set on Error (preserves SDK error code)', () => {
    const { sink, onTerminal } = makeSink()
    const ev = makeSinkEvents(sink)
    const err = new Error('specific failure') as Error & { code?: string }
    err.code = 'SessionNotFound'
    ev.onDead?.(err)
    expect(onTerminal).toHaveBeenCalledWith(
      expect.objectContaining({
        status: 'error',
        error: expect.objectContaining({ code: 'SessionNotFound', message: 'specific failure' }),
      }),
    )
  })

  it('falls back to InternalError code for non-Error throws', () => {
    const { sink, onTerminal } = makeSink()
    const ev = makeSinkEvents(sink)
    ev.onDead?.('some string error')
    expect(onTerminal).toHaveBeenCalledWith(
      expect.objectContaining({
        status: 'error',
        error: { code: 'InternalError', message: 'some string error' },
      }),
    )
  })
})
