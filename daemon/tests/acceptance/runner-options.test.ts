import { describe, expect, it } from 'vitest'
import {
  buildRuntimeAcceptanceResult,
  hasFailedRuntime,
  parseAcceptanceArgs,
  shouldCleanWebappE2eArtifacts,
} from './runner-options.mjs'

describe('acceptance runner options', () => {
  it('parses the webapp E2E mode and forwards Playwright arguments', () => {
    const options = parseAcceptanceArgs(['--mode=webapp-e2e', '--grep=Models', '--headed'])

    expect(options).toMatchObject({ mode: 'webapp-e2e', keepArtifacts: false })
    expect(options.playwrightArgs).toEqual(['--grep=Models', '--headed'])
  })

  it('only preserves E2E artifacts when explicitly requested', () => {
    expect(shouldCleanWebappE2eArtifacts(parseAcceptanceArgs(['--mode=webapp-e2e']))).toBe(true)
    expect(
      shouldCleanWebappE2eArtifacts(parseAcceptanceArgs(['--mode=webapp-e2e', '--keep-artifacts'])),
    ).toBe(false)
    expect(shouldCleanWebappE2eArtifacts(parseAcceptanceArgs(['--mode=test']))).toBe(false)
  })

  it('requires both comment and clean-turn evidence for every successful runtime', () => {
    expect(hasFailedRuntime([{ ok: true }, { ok: false }])).toBe(true)
    expect(hasFailedRuntime([{ ok: true }])).toBe(true)
    expect(
      hasFailedRuntime([
        {
          ok: true,
          comment_received: true,
          clean_completion: true,
          turn_result: 'success',
          turn_terminal_seq: 9,
        },
      ]),
    ).toBe(false)
  })

  it('preserves self-test comment and clean-completion evidence in the report row', () => {
    expect(
      buildRuntimeAcceptanceResult({
        runtime: 'claude',
        agentId: 'rt-claude',
        durationMs: 1234,
        result: {
          ok: false,
          error: 'turn failed',
          failure_reason: 'turn_error',
          agent_comment: '收到',
          comment_received: true,
          clean_completion: false,
          turn_result: 'error',
          turn_terminal_seq: 17,
          task_id: 't1',
          session_id: 's1',
        },
      }),
    ).toEqual({
      runtime: 'claude',
      agent_id: 'rt-claude',
      ok: false,
      error: 'turn failed',
      failure_reason: 'turn_error',
      agent_comment: '收到',
      comment_received: true,
      clean_completion: false,
      turn_result: 'error',
      turn_terminal_seq: 17,
      duration_ms: 1234,
      task_id: 't1',
      session_id: 's1',
    })
  })

  it('marks missing evidence explicitly for transport-level failures', () => {
    expect(
      buildRuntimeAcceptanceResult({
        runtime: 'codex',
        agentId: 'rt-codex',
        durationMs: 45_000,
        result: { ok: false, error: 'Client timeout', failure_reason: 'client_timeout' },
      }),
    ).toMatchObject({
      failure_reason: 'client_timeout',
      comment_received: false,
      clean_completion: false,
      turn_result: 'none',
      turn_terminal_seq: null,
    })
  })
})
