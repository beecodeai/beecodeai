import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  assertCleanupResult,
  assertResumeEvidence,
  assertSubscribeResponse,
  assertUnsubscribeResponse,
  buildCloseFailureEvidence,
  buildGitTurnPrompt,
  buildInterruptToolPrompt,
  buildRecoveryToolPrompt,
  buildTurnFailureEvidence,
  buildWorkerCrashToolPrompt,
  countCompletedTurnFacts,
  hasAgentCommentAfterPrompt,
  hasCompletedToolCall,
  hasInterruptedResult,
  hasPendingToolCall,
  hasSessionTerminalFact,
  isMessageStoreReady,
  isRetryableInterruptError,
  isRuntimeWorkerCommand,
  rethrowWithFailureEvidence,
  selectRuntimeWorkerCrashTarget,
  waitFor,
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

  it('retries transient SQLite read conflicts without hiding other failures', async () => {
    let attempts = 0
    await expect(
      waitFor(
        async () => {
          attempts += 1
          if (attempts === 1)
            throw Object.assign(new Error('database is locked'), { code: 'SQLITE_BUSY' })
          return true
        },
        'SQLite observation',
        1_000,
      ),
    ).resolves.toBe(true)
    expect(attempts).toBe(2)

    await expect(
      waitFor(async () => {
        throw new Error('provider failed')
      }, 'business observation'),
    ).rejects.toThrow('provider failed')
  })

  it('preserves the original failure when evidence collection also fails', async () => {
    const original = new Error('turn deadline exceeded')

    await expect(
      rethrowWithFailureEvidence(original, async () => {
        throw Object.assign(new Error('database is locked'), { code: 'SQLITE_LOCKED' })
      }),
    ).rejects.toThrow('turn deadline exceeded: evidence unavailable (database is locked)')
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

  it('summarizes recovery failure facts without retaining message or provider content', () => {
    const evidence = buildTurnFailureEvidence({
      stage: 'second-turn',
      checkpoint: { runtimeSessionId: 'runtime-secret-id', lastConsumedEventId: 14 },
      eventContent: 'recovery-secret-content',
      agentId: 7,
      taskEvents: [
        { id: 13, type: 'comment', content: 'earlier' },
        { id: 14, type: 'comment', content: 'recovery-secret-content' },
        { id: 15, type: 'comment', content: 'wrong-content', authorId: 7 },
        { id: 16, type: 'comment', content: 'recovery-secret-content', authorId: 8 },
      ],
      baselineSeq: 29,
      messageStoreMaxSeq: 32,
      messages: [
        {
          seq: 28,
          kind: 'raw',
          contentType: 'control_fact',
          content: {
            type: 'session-terminal',
            reason: 'closed',
            closeInfo: { closeCause: 'resource_killed', lastActiveAt: 123 },
          },
        },
        {
          seq: 30,
          kind: 'raw',
          contentType: 'user_prompt',
          content: { text: 'recovery-secret-content' },
        },
        {
          seq: 31,
          kind: 'raw',
          contentType: 'control_fact',
          content: {
            type: 'turn-ended',
            outcome: 'turn-error',
            errorMessage: 'provider key sk-sensitive at https://provider.invalid',
          },
        },
        {
          seq: 32,
          kind: 'raw',
          contentType: 'control_fact',
          content: {
            type: 'session-terminal',
            reason: 'dead',
            code: 'RUNTIME_WORKER_EVENT_STREAM_FAILED',
            cause: { token: 'sk-sensitive' },
          },
        },
      ],
      serverSession: { lastStatus: 'failed', description: 'secret' },
      workerPid: undefined,
      workerGatePid: 4321,
      requestFacts: [
        {
          endpointRole: 'daemon',
          requestId: 'request-secret',
          method: 'POST',
          path: '/api/worker/input',
          status: 500,
          at: 100,
        },
      ],
    })

    expect(evidence).toEqual({
      stage: 'second-turn',
      eventId: 14,
      taskEvents: {
        commentsAfterPrompt: [
          {
            authorMatchesAgent: true,
            contentMatchesExpected: false,
            contentContainsExpected: false,
            contentLength: 13,
          },
          {
            authorMatchesAgent: false,
            contentMatchesExpected: true,
            contentContainsExpected: true,
            contentLength: 23,
          },
        ],
      },
      checkpoint: { runtimeSessionPresent: true, lastConsumedEventId: 14 },
      messageStore: {
        baselineSeq: 29,
        maxSeq: 32,
        rowCounts: {
          'raw:control_fact': 2,
          'raw:user_prompt': 1,
        },
        turnOutcomes: ['turn-error'],
        sessionTerminals: [{ reason: 'dead', code: 'RUNTIME_WORKER_EVENT_STREAM_FAILED' }],
        latestSessionTerminal: { reason: 'dead', code: 'RUNTIME_WORKER_EVENT_STREAM_FAILED' },
      },
      serverSession: { lastStatus: 'failed' },
      processes: { workerAlive: false, workerGateAlive: true },
      requests: [
        {
          endpointRole: 'daemon',
          method: 'POST',
          path: '/api/worker/input',
          status: 500,
          count: 1,
        },
      ],
    })
    const serialized = JSON.stringify(evidence)
    expect(serialized).not.toContain('recovery-secret-content')
    expect(serialized).not.toContain('runtime-secret-id')
    expect(serialized).not.toContain('sk-sensitive')
    expect(serialized).not.toContain('provider.invalid')
    expect(serialized).not.toContain('request-secret')
  })

  it('summarizes close failure facts without retaining payload content', () => {
    const evidence = buildCloseFailureEvidence({
      messages: [
        {
          seq: 40,
          contentType: 'control_fact',
          content: {
            type: 'session-terminal',
            reason: 'dead',
            code: 'RUNTIME_WORKER_EXITED',
            message: 'provider secret',
          },
        },
        {
          seq: 44,
          contentType: 'control_fact',
          content: {
            type: 'session-terminal',
            reason: 'closed',
            closeInfo: { closeCause: 'manual', detail: 'secret' },
          },
        },
      ],
      serverSession: { lastStatus: 'ended', description: 'secret' },
      frames: [
        { type: 'subscribe-response', ok: true, result: { secret: true } },
        {
          type: 'session-event',
          event: { seq: 40, type: 'session-terminal', data: { reason: 'dead', secret: true } },
        },
        {
          type: 'session-event',
          event: { seq: 43, type: 'SDKMessage', data: { content: 'secret' } },
        },
        {
          type: 'relay-error',
          error: { code: 'InvalidSseSequence', message: 'secret endpoint' },
        },
      ],
    })

    expect(evidence).toEqual({
      messageStore: {
        maxSeq: 44,
        sessionTerminals: [
          { seq: 40, reason: 'dead', code: 'RUNTIME_WORKER_EXITED' },
          { seq: 44, reason: 'closed', closeCause: 'manual' },
        ],
      },
      serverSession: { lastStatus: 'ended' },
      relay: {
        frameCounts: {
          'relay-error': 1,
          'session-event': 2,
          'subscribe-response': 1,
        },
        sessionEvents: [
          { seq: 40, type: 'session-terminal', reason: 'dead' },
          { seq: 43, type: 'SDKMessage' },
        ],
        errors: [{ type: 'relay-error', code: 'InvalidSseSequence' }],
      },
    })
    expect(JSON.stringify(evidence)).not.toContain('secret')
  })

  it('retains a pre-baseline close cause without counting old message rows', () => {
    const evidence = buildTurnFailureEvidence({
      stage: 'second-turn',
      checkpoint: { runtimeSessionId: 'runtime-1', lastConsumedEventId: 14 },
      eventContent: 'second prompt',
      agentId: 7,
      taskEvents: [{ id: 14, type: 'comment', content: 'second prompt' }],
      baselineSeq: 29,
      messageStoreMaxSeq: 29,
      messages: [
        {
          seq: 29,
          kind: 'raw',
          contentType: 'control_fact',
          content: {
            type: 'session-terminal',
            reason: 'closed',
            closeInfo: { closeCause: 'idle_timeout', lastActiveAt: 123 },
          },
        },
      ],
      serverSession: { lastStatus: 'ended' },
      workerPid: undefined,
      workerGatePid: undefined,
      requestFacts: [],
    })

    expect(evidence.messageStore).toEqual({
      baselineSeq: 29,
      maxSeq: 29,
      rowCounts: {},
      turnOutcomes: [],
      sessionTerminals: [],
      latestSessionTerminal: { reason: 'closed', closeCause: 'idle_timeout' },
    })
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

  it('correlates a same-Agent comment by event order instead of model-authored wording', () => {
    const events = [
      { id: 10, type: 'comment', content: 'old response', authorId: 7 },
      { id: 11, type: 'comment', content: 'recovery prompt', authorId: 1 },
      { id: 12, type: 'comment', content: 'model chose different wording', authorId: 7 },
    ]

    expect(hasAgentCommentAfterPrompt(events, 'recovery prompt', 7)).toBe(true)
    expect(hasAgentCommentAfterPrompt(events, 'recovery prompt', 8)).toBe(false)
  })

  it('builds a single deterministic recovery API command', () => {
    expect(buildRecoveryToolPrompt('Recovery turn', 'nonce-123', 42, 'claude')).toBe(
      'Recovery turn: Your only action must be to invoke the Bash tool immediately with exactly `beecodeai comment create --task-id 42 --content nonce-123`. Do not send text or finish the turn before invoking that tool.',
    )
    expect(buildRecoveryToolPrompt('Recovery turn', 'nonce-123', 42, 'qwencode')).toBe(
      'Recovery turn: Use the run_shell_command tool now. Execute exactly `beecodeai comment create --task-id 42 --content nonce-123`. Do not explain, do not reply with text, and do not finish before calling the tool.',
    )
  })

  it('uses the Qwen SDK shell tool name for the interrupt turn', () => {
    expect(buildInterruptToolPrompt('qwencode', 42, 'interrupt-probe')).toBe(
      "Interrupt test: Use the run_shell_command tool now to satisfy the required task reply and start the lifecycle probe in one action. Execute exactly `beecodeai comment create --task-id 42 --content \"$(cat <<'MDEOF'\ninterrupt-probe\nMDEOF\n)\" && /bin/bash -lc 'sleep 30'`. Do not explain or send any separate text.",
    )
    expect(buildInterruptToolPrompt('claude', 42, 'interrupt-probe')).toBe(
      "Interrupt test: Your only action must be to invoke the Bash tool immediately with exactly `/bin/bash -lc 'sleep 30'`. Do not send text or finish the turn before invoking that tool.",
    )
  })

  it('uses the Qwen SDK shell tool name for the Worker crash turn', () => {
    expect(buildWorkerCrashToolPrompt('qwencode', 42, 'worker-crash-probe')).toBe(
      "Worker crash test: Use the run_shell_command tool now to satisfy the required task reply and start the lifecycle probe in one action. Execute exactly `beecodeai comment create --task-id 42 --content \"$(cat <<'MDEOF'\nworker-crash-probe\nMDEOF\n)\" && /bin/bash -lc 'sleep 30'`. Do not explain or send any separate text.",
    )
    expect(buildWorkerCrashToolPrompt('claude', 42, 'worker-crash-probe')).toBe(
      "Worker crash test: Your only action must be to invoke the Bash tool immediately with exactly `/bin/bash -lc 'sleep 30'`. Do not send text or finish the turn before invoking that tool.",
    )
  })

  it('keeps the Server Task open between lifecycle turns', () => {
    expect(buildGitTurnPrompt('First turn', 'nonce-123', 42)).toBe(
      'First turn: Read seed.txt. Create runtime-nonce-123.txt containing exactly nonce-123. Run `beecodeai comment create --task-id 42 --content nonce-123`. Do not close the Task or change its Agent assignments. After the comment command succeeds, end only this turn.',
    )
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

  it('identifies a Windows command-line Worker for the requested Session', () => {
    expect(
      isRuntimeWorkerCommand(
        'beecodeai.exe __internal worker --session-id 42 --daemon-url http://127.0.0.1',
        42,
      ),
    ).toBe(true)
    expect(isRuntimeWorkerCommand('beecodeai.exe __internal worker --session-id 43', 42)).toBe(
      false,
    )
  })

  it('selects the exec-replaced Worker as the Linux crash target', () => {
    expect(
      selectRuntimeWorkerCrashTarget({
        platform: 'linux',
        workerPid: 123,
        workerGatePid: undefined,
      }),
    ).toBe(123)
  })
})
