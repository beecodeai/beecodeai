import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  assertCleanupResult,
  assertResumeEvidence,
  assertSubscribeResponse,
  assertUnsubscribeResponse,
  countCompletedTurnFacts,
  hasCompletedToolCall,
  hasInterruptedResult,
  hasPendingToolCall,
  hasSessionTerminalFact,
  isMessageStoreReady,
  isRetryableInterruptError,
  isRuntimeWorkerCommand,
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

  it('accepts only the matching canonical relay drain response', () => {
    expect(
      assertUnsubscribeResponse(
        { type: 'unsubscribe-response', requestId: 'drain-1', ok: true },
        'drain-1',
      ),
    ).toBe(true)
    expect(assertUnsubscribeResponse({ type: 'session-event' }, 'drain-1')).toBeUndefined()
    expect(() =>
      assertUnsubscribeResponse(
        { type: 'unsubscribe-response', requestId: 'other', ok: true },
        'drain-1',
      ),
    ).toThrow('Server WS unsubscribe response request mismatch')
    expect(() =>
      assertUnsubscribeResponse(
        {
          type: 'unsubscribe-response',
          requestId: 'drain-1',
          ok: false,
          error: { code: 'RelayFailure', message: 'Relay did not drain' },
        },
        'drain-1',
      ),
    ).toThrow('Server WS unsubscribe failed: RelayFailure: Relay did not drain')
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

  it('requires a matched normalized tool_use and tool_result fact', () => {
    expect(
      hasCompletedToolCall([
        { type: 'assistant', message: { content: [{ type: 'tool_use', id: 'call-1' }] } },
        { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'call-1' }] } },
      ]),
    ).toBe(true)
    expect(
      hasCompletedToolCall([
        { type: 'assistant', message: { content: [{ type: 'tool_use', id: 'call-1' }] } },
        { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'other' }] } },
      ]),
    ).toBe(false)
    expect(
      hasCompletedToolCall([
        { type: 'tool_use', id: 'call-1' },
        { type: 'tool_result', tool_use_id: 'call-1', is_error: true },
      ]),
    ).toBe(false)
  })

  it('detects an in-flight tool call without a result', () => {
    expect(hasPendingToolCall([{ type: 'tool_use', id: 'call-1' }])).toBe(true)
    expect(
      hasPendingToolCall([
        { type: 'tool_use', id: 'call-1' },
        { type: 'tool_result', tool_use_id: 'call-1' },
      ]),
    ).toBe(false)
    expect(
      hasPendingToolCall([
        { type: 'tool_use', id: 'call-1' },
        { type: 'tool_result', tool_use_id: 'call-1', is_error: true },
      ]),
    ).toBe(false)
  })

  it('detects only the explicit normalized interruption terminal', () => {
    expect(
      hasInterruptedResult([
        {
          type: 'result',
          subtype: 'success',
          is_error: false,
          terminal_reason: 'aborted_streaming',
        },
      ]),
    ).toBe(true)
    expect(hasInterruptedResult([{ type: 'result', subtype: 'success', is_error: false }])).toBe(
      false,
    )
  })

  it('retries only a transient interrupt conflict', () => {
    expect(isRetryableInterruptError(new Error('daemon/session/interrupt failed with 409'))).toBe(
      true,
    )
    expect(isRetryableInterruptError(new Error('daemon/session/interrupt failed with 500'))).toBe(
      false,
    )
  })

  it('requires a preserved runtime checkpoint and Server Session after Daemon restart', () => {
    expect(
      assertResumeEvidence(
        { runtimeSessionId: 'runtime-1', lastConsumedEventId: 8 },
        { runtimeSessionId: 'runtime-1', lastConsumedEventId: 12 },
        42,
        { id: 42 },
        { previousPid: 100, currentPid: 101 },
      ),
    ).toEqual({
      preRestartCheckpointPresent: true,
      checkpointPreserved: true,
      serverSessionPreserved: true,
      daemonProcessReplaced: true,
    })
    expect(() =>
      assertResumeEvidence(
        { runtimeSessionId: 'runtime-1', lastConsumedEventId: 8 },
        { runtimeSessionId: 'runtime-2', lastConsumedEventId: 12 },
        42,
        { id: 42 },
        { previousPid: 100, currentPid: 101 },
      ),
    ).toThrow('runtime checkpoint was not preserved')
  })

  it('counts completed turns from durable control facts', () => {
    expect(
      countCompletedTurnFacts([
        { contentType: 'control_fact', content: { type: 'turn-ended', outcome: 'completed' } },
        { contentType: 'control_fact', content: { type: 'turn-ended', outcome: 'turn-error' } },
        { contentType: 'sdk_message', content: { type: 'turn-ended', outcome: 'completed' } },
        { contentType: 'control_fact', content: { type: 'session-terminal', reason: 'closed' } },
      ]),
    ).toBe(1)
  })

  it('detects a durable session terminal fact', () => {
    expect(
      hasSessionTerminalFact(
        [{ contentType: 'control_fact', content: { type: 'session-terminal', reason: 'dead' } }],
        'dead',
      ),
    ).toBe(true)
    expect(
      hasSessionTerminalFact(
        [{ contentType: 'control_fact', content: { type: 'session-terminal', reason: 'closed' } }],
        'dead',
      ),
    ).toBe(false)
  })

  it('identifies only the internal Worker for the requested Session', () => {
    expect(
      isRuntimeWorkerCommand(
        [
          '/opt/beecodeai',
          '__internal',
          'worker',
          '--session-id',
          '42',
          '--daemon-url',
          'http://127.0.0.1',
        ].join('\0'),
        42,
      ),
    ).toBe(true)
    expect(
      isRuntimeWorkerCommand(
        [
          '/opt/beecodeai',
          '__internal',
          'worker-gate',
          '--session-id',
          '42',
          '--daemon-url',
          'http://127.0.0.1',
        ].join('\0'),
        42,
      ),
    ).toBe(false)
  })
})
