import { describe, expect, it } from 'vitest'
import { normalizedSessionMessageToSequencedEvent } from '../../src/session/normalized-message-event'

describe('normalizedSessionMessageToSequencedEvent', () => {
  it('projects an SDK message without changing its payload', () => {
    const content = { type: 'assistant', message: { role: 'assistant', content: [] } }
    expect(
      normalizedSessionMessageToSequencedEvent({
        sessionId: 434159,
        runtimeType: 'claude',
        seq: 11,
        kind: 'normalized',
        contentType: 'sdk_message',
        refSeq: 10,
        content,
        createdAt: 1_784_251_199_000,
      }),
    ).toEqual({
      seq: 11,
      sessionId: 434159,
      timestamp: 1_784_251_199_000,
      event: { kind: 'sdk', data: content },
    })
  })

  it('projects a stored user prompt as a UserPrompt buffer event', () => {
    expect(
      normalizedSessionMessageToSequencedEvent({
        sessionId: 434159,
        runtimeType: 'claude',
        seq: 17,
        kind: 'normalized',
        contentType: 'user_prompt',
        refSeq: 16,
        content: { text: 'hello' },
        createdAt: 1_784_251_200_000,
      }),
    ).toEqual({
      seq: 17,
      sessionId: 434159,
      timestamp: 1_784_251_200_000,
      event: { kind: 'user_prompt', data: { text: 'hello' } },
    })
  })

  it('projects terminal storage content to the terminal buffer payload', () => {
    expect(
      normalizedSessionMessageToSequencedEvent({
        sessionId: 434159,
        runtimeType: 'claude',
        seq: 19,
        kind: 'normalized',
        contentType: 'SessionTerminated',
        refSeq: 18,
        content: { reason: 'dead', code: 'InternalError', message: 'process exited' },
        createdAt: 1_784_251_200_100,
      }),
    ).toEqual({
      seq: 19,
      sessionId: 434159,
      timestamp: 1_784_251_200_100,
      event: {
        kind: 'terminal',
        reason: 'dead',
        sessionId: 434159,
        error: { code: 'InternalError', message: 'process exited' },
      },
    })
  })

  it('preserves the Runtime close cause in the terminal wire payload', () => {
    expect(
      normalizedSessionMessageToSequencedEvent({
        sessionId: 434159,
        runtimeType: 'goose',
        seq: 21,
        kind: 'normalized',
        contentType: 'SessionTerminated',
        refSeq: 20,
        content: { reason: 'closed', closeCause: 'idle_timeout' },
        createdAt: 1_784_251_200_200,
      }).event,
    ).toEqual({
      kind: 'terminal',
      reason: 'closed',
      sessionId: 434159,
      closeCause: 'idle_timeout',
    })
  })

  it('preserves the close cause on a dead terminal wire payload', () => {
    expect(
      normalizedSessionMessageToSequencedEvent({
        sessionId: 434159,
        runtimeType: 'deepseekharness',
        seq: 22,
        kind: 'normalized',
        contentType: 'SessionTerminated',
        refSeq: 21,
        content: {
          reason: 'dead',
          code: 'RUNTIME_WORKER_CLOSE_FAILED',
          message: 'runtime close failed: shutdown 超时',
          closeCause: 'idle_timeout',
        },
        createdAt: 1_784_251_200_250,
      }).event,
    ).toEqual({
      kind: 'terminal',
      reason: 'dead',
      sessionId: 434159,
      closeCause: 'idle_timeout',
      error: {
        code: 'RUNTIME_WORKER_CLOSE_FAILED',
        message: 'runtime close failed: shutdown 超时',
      },
    })
  })

  it('passes a circuit-breaker notice through the terminal wire payload', () => {
    expect(
      normalizedSessionMessageToSequencedEvent({
        sessionId: 434159,
        runtimeType: 'claude',
        seq: 23,
        kind: 'normalized',
        contentType: 'SessionTerminated',
        refSeq: 22,
        content: {
          reason: 'dead',
          code: 'RUNTIME_WORKER_CLOSE_FAILED',
          message: 'runtime close failed',
          notice: '⚠️ 系统提醒：你的会话因「进程数接近上限」被资源熔断终止。',
        },
        createdAt: 1_784_251_200_300,
      }).event,
    ).toEqual({
      kind: 'terminal',
      reason: 'dead',
      sessionId: 434159,
      notice: '⚠️ 系统提醒：你的会话因「进程数接近上限」被资源熔断终止。',
      error: { code: 'RUNTIME_WORKER_CLOSE_FAILED', message: 'runtime close failed' },
    })
  })

  it('rejects a non-string notice', () => {
    expect(() =>
      normalizedSessionMessageToSequencedEvent({
        sessionId: 434159,
        runtimeType: 'claude',
        seq: 25,
        kind: 'normalized',
        contentType: 'SessionTerminated',
        refSeq: 24,
        content: { reason: 'closed', notice: 42 },
        createdAt: 1_784_251_200_400,
      }),
    ).toThrowError('Invalid session_terminated notice')
  })
})
