import { describe, expect, it } from 'vitest'
import { normalizeClaudeMessage } from '../../../src/runtime/claude/message-normalizer'

function makeResult(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    type: 'result',
    subtype: 'error_during_execution',
    is_error: true,
    result: 'provider-shaped abort',
    errors: ['[ede_diagnostic] result_type=user'],
    terminal_reason: 'aborted_streaming',
    duration_ms: 123,
    duration_api_ms: 100,
    num_turns: 1,
    usage: { input_tokens: 10 },
    modelUsage: { 'glm-5.3-flash': { inputTokens: 10 } },
    uuid: 'result-uuid',
    session_id: 'native-session-id',
    ...overrides,
  }
}

describe('normalizeClaudeMessage result classification', () => {
  it.each(['aborted_streaming', 'aborted_tools'])(
    'normalizes %s as interrupted while preserving raw evidence and result metadata',
    (terminalReason) => {
      const raw = makeResult({ terminal_reason: terminalReason })

      const output = normalizeClaudeMessage(raw)

      expect(output.raw).toBe(raw)
      const { errors: _errors, ...expected } = raw
      expect(output.normalized).toEqual([
        { ...expected, subtype: 'success', is_error: false, result: 'Turn interrupted' },
      ])
      expect(output.normalized[0]).not.toHaveProperty('errors')
    },
  )

  it.each(['api_error', 'model_error', undefined])(
    'preserves a real error with terminal reason %s',
    (terminalReason) => {
      const raw = makeResult({ terminal_reason: terminalReason })

      const output = normalizeClaudeMessage(raw)

      expect(output.raw).toBe(raw)
      expect(output.normalized).toEqual([raw])
    },
  )

  it('preserves a normal success result', () => {
    const raw = makeResult({
      subtype: 'success',
      is_error: false,
      result: 'done',
      errors: undefined,
      terminal_reason: 'completed',
    })

    const output = normalizeClaudeMessage(raw)

    expect(output.raw).toBe(raw)
    expect(output.normalized).toEqual([raw])
  })
})

describe('normalizeClaudeMessage compact_boundary', () => {
  it('normalizes compact_boundary to one context_compaction marker while preserving raw', () => {
    const raw = {
      type: 'system',
      subtype: 'compact_boundary',
      compact_metadata: { trigger: 'auto', pre_tokens: 120000 },
      uuid: 'cb-uuid',
      session_id: 'native-session-id',
    }

    const output = normalizeClaudeMessage(raw)

    expect(output.raw).toBe(raw)
    expect(output.normalized).toEqual([{ type: 'system', subtype: 'context_compaction' }])
    expect(output.rawContentType).toBe('sdk_message')
  })
})
