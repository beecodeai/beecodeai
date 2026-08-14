import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  assertCleanupResult,
  assertSubscribeResponse,
  isMessageStoreReady,
} from '../../../src/acceptance/production/git-task'
import { SessionMessageWriter } from '../../../src/session/message-store/sqlite-store'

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

  it('requires the production messages schema before opening the relay', async () => {
    const root = await mkdtemp(join(tmpdir(), 'beecodeai-git-store-'))
    try {
      const emptyPath = join(root, 'empty.sqlite')
      await writeFile(emptyPath, '')
      expect(isMessageStoreReady(emptyPath, 'session-empty')).toBe(false)

      const readyPath = join(root, 'ready.sqlite')
      const writer = new SessionMessageWriter('session-ready', readyPath)
      try {
        expect(isMessageStoreReady(readyPath, 'session-ready')).toBe(true)
      } finally {
        writer.close()
      }
      expect(isMessageStoreReady(readyPath, 'session-ready')).toBe(true)
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  it('accepts only the canonical Daemon cleanup response', () => {
    expect(() => assertCleanupResult({ status: 'cleaned' })).not.toThrow()
    expect(() => assertCleanupResult({ status: 'already-cleaned' })).toThrow(
      'Git Task cleanup returned an invalid response',
    )
    expect(() => assertCleanupResult({ status: 'cleaned', extra: true })).toThrow(
      'Git Task cleanup returned an invalid response',
    )
  })
})
