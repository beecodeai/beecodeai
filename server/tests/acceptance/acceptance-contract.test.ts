import { describe, expect, it } from 'vitest'
import { AcceptanceCaseRecordSchema } from '../../src/acceptance-contract.js'

const targetCase = {
  id: 1,
  runId: 1,
  scope: 'target' as const,
  scenario: 'kickoff' as const,
  status: 'queued' as const,
  targetIndex: 0,
  round: 1 as const,
  computerId: null,
  representativeTargetIndex: null,
  prompt: 'Complete the acceptance action.',
  evidence: null,
  error: null,
  taskId: null,
  sessionId: null,
  createdAt: 1,
  updatedAt: 1,
  startedAt: null,
  completedAt: null,
}

describe('AcceptanceCaseRecordSchema', () => {
  it('accepts only the target key shape for target-scoped scenarios', () => {
    expect(AcceptanceCaseRecordSchema.safeParse(targetCase).success).toBe(true)
    expect(AcceptanceCaseRecordSchema.safeParse({ ...targetCase, computerId: 1 }).success).toBe(
      false,
    )
    expect(AcceptanceCaseRecordSchema.safeParse({ ...targetCase, targetIndex: null }).success).toBe(
      false,
    )
    expect(
      AcceptanceCaseRecordSchema.safeParse({
        ...targetCase,
        scenario: 'daemon-crash-and-resume',
      }).success,
    ).toBe(false)
  })

  it('accepts only the computer key shape for daemon crash cases', () => {
    const computerCase = {
      ...targetCase,
      scope: 'computer' as const,
      scenario: 'daemon-crash-and-resume' as const,
      targetIndex: null,
      round: null,
      computerId: 1,
      representativeTargetIndex: 0,
    }
    expect(AcceptanceCaseRecordSchema.safeParse(computerCase).success).toBe(true)
    expect(AcceptanceCaseRecordSchema.safeParse({ ...computerCase, round: 1 }).success).toBe(false)
    expect(
      AcceptanceCaseRecordSchema.safeParse({
        ...computerCase,
        representativeTargetIndex: null,
      }).success,
    ).toBe(false)
    expect(
      AcceptanceCaseRecordSchema.safeParse({ ...computerCase, scenario: 'kickoff' }).success,
    ).toBe(false)
  })
})
