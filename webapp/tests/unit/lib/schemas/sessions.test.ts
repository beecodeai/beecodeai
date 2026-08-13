import { describe, expect, it } from 'vitest'
import { SESSION_LAST_STATUS_VALUES, SessionRowSchema } from '@/lib/schemas/sessions.js'

const VALID_ROW = {
  id: 'sess-1',
  task_id: 'task-1',
  agent_id: 'agent-1',
  computer_id: 'computer-1',
  desired_state: 'active',
  desired_reason: null,
  last_status: null,
  last_status_at: null,
  created_at: 1700000000000,
  updated_at: 1700000000000,
  desired_ended_at: null,
} as const

describe('SessionRowSchema — canonical central projection', () => {
  it('accepts null and every canonical last_status value', () => {
    expect(SessionRowSchema.safeParse(VALID_ROW).success).toBe(true)
    for (const last_status of SESSION_LAST_STATUS_VALUES) {
      expect(
        SessionRowSchema.safeParse({
          ...VALID_ROW,
          last_status,
          last_status_at: 1700000001000,
        }).success,
        `last_status=${last_status} should be accepted`,
      ).toBe(true)
    }
  })

  it('rejects the removed Runtime-shaped status and ended_at fields', () => {
    expect(
      SessionRowSchema.safeParse({
        ...VALID_ROW,
        status: 'turn-error',
        ended_at: 1700000001000,
      }).success,
    ).toBe(true)
    expect(SessionRowSchema.safeParse({ ...VALID_ROW, last_status: 'turn-error' }).success).toBe(
      false,
    )
  })

  it('accepts desired_ended_at as null or number without deriving last_status', () => {
    expect(SessionRowSchema.safeParse({ ...VALID_ROW, desired_ended_at: null }).success).toBe(true)
    expect(
      SessionRowSchema.safeParse({
        ...VALID_ROW,
        desired_state: 'ended',
        desired_reason: 'close',
        desired_ended_at: 1700000001000,
        last_status: 'idle',
        last_status_at: 1700000000000,
      }).success,
    ).toBe(true)
  })
})
