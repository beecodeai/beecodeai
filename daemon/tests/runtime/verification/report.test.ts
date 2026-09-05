import { describe, expect, it } from 'vitest'
import {
  RUNTIME_VERIFICATION_CURRICULUM_VERSION,
  RUNTIME_VERIFICATION_SCENARIOS,
  redactProviderEnvValues,
  summarizeScenarios,
} from '../../../src/runtime/verification/report'

describe('Runtime verification report contract', () => {
  it('freezes the six independent L2 curriculum cases', () => {
    expect(RUNTIME_VERIFICATION_CURRICULUM_VERSION).toBe('runtime-adapter-v4')
    expect(RUNTIME_VERIFICATION_SCENARIOS).toEqual([
      'open-first-turn',
      'tool-call-contract',
      'steer-active-turn',
      'interrupt-contract',
      'resume-contract',
      'close-contract',
    ])
  })

  it('summarizes passed, failed, and unavailable scenarios independently', () => {
    expect(
      summarizeScenarios([{ status: 'passed' }, { status: 'failed' }, { status: 'unavailable' }]),
    ).toEqual({ passed: 1, failed: 1, unavailable: 1, total: 3 })
  })

  it('removes provider env values from nested report evidence', () => {
    const sanitized = redactProviderEnvValues(
      {
        message: 'request failed with token secret-123',
        nested: [{ authorization: 'Bearer secret-123' }, { 'secret-456': 'secret-456' }],
      },
      { API_TOKEN: 'secret-123', SECOND_TOKEN: 'secret-456', EMPTY: '' },
    )

    const serialized = JSON.stringify(sanitized)
    expect(serialized).not.toContain('secret-123')
    expect(serialized).not.toContain('secret-456')
    expect(serialized).toContain('[REDACTED]')
  })
})
