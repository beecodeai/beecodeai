import { describe, expect, it } from 'vitest'
import { assertSubscribeResponse } from '../../../src/acceptance/production/git-task'

describe('production Git Task WS subscription', () => {
  it('accepts only the matching canonical success response', () => {
    expect(
      assertSubscribeResponse(
        { type: 'subscribe-response', requestId: 'request-1', ok: true, result: {} },
        'request-1',
      ),
    ).toBe(true)
    expect(assertSubscribeResponse({ type: 'session-event' }, 'request-1')).toBeUndefined()
  })

  it('preserves only the bounded canonical error code and message', () => {
    expect(() =>
      assertSubscribeResponse(
        {
          type: 'subscribe-response',
          requestId: 'request-1',
          ok: false,
          error: { code: 'SessionNotFound', message: 'Session not found' },
        },
        'request-1',
      ),
    ).toThrow('Server WS subscribe failed: SessionNotFound: Session not found')
    expect(() =>
      assertSubscribeResponse(
        {
          type: 'subscribe-response',
          requestId: 'request-1',
          ok: false,
          error: { code: 'Invalid', message: 'x'.repeat(257) },
        },
        'request-1',
      ),
    ).toThrow('Server WS subscribe returned an invalid error')
  })
})
