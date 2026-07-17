import { describe, expect, it } from 'vitest'
import { normalizedSessionMessageToSequencedEvent } from '../../src/session/normalized-message-event'

describe('normalizedSessionMessageToSequencedEvent', () => {
  it('projects an SDK message without changing its payload', () => {
    const content = { type: 'assistant', message: { role: 'assistant', content: [] } }
    expect(
      normalizedSessionMessageToSequencedEvent({
        sessionId: 'session-1',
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
      sessionId: 'session-1',
      timestamp: 1_784_251_199_000,
      event: { kind: 'sdk', data: content },
    })
  })

  it('projects a stored user prompt as a UserPrompt buffer event', () => {
    expect(
      normalizedSessionMessageToSequencedEvent({
        sessionId: 'session-1',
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
      sessionId: 'session-1',
      timestamp: 1_784_251_200_000,
      event: { kind: 'user_prompt', data: { text: 'hello' } },
    })
  })

  it('projects terminal storage content to the terminal buffer payload', () => {
    expect(
      normalizedSessionMessageToSequencedEvent({
        sessionId: 'session-1',
        runtimeType: 'claude',
        seq: 19,
        kind: 'normalized',
        contentType: 'session_terminated',
        refSeq: 18,
        content: { reason: 'dead', code: 'InternalError', message: 'process exited' },
        createdAt: 1_784_251_200_100,
      }),
    ).toEqual({
      seq: 19,
      sessionId: 'session-1',
      timestamp: 1_784_251_200_100,
      event: {
        kind: 'terminal',
        reason: 'dead',
        sessionId: 'session-1',
        error: { code: 'InternalError', message: 'process exited' },
      },
    })
  })
})
