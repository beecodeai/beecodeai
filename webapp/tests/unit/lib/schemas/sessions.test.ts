import { describe, expect, it } from 'vitest'
import { SESSION_LAST_STATUS_VALUES, SessionRowSchema } from '@/lib/schemas/sessions.js'

const VALID_ROW = {
  id: 11,
  taskId: 101,
  agentId: 21,
  computerId: 31,
  desiredState: 'active',
  desiredReason: null,
  lastStatus: null,
  lastStatusAt: null,
  createdAt: 1700000000000,
  updatedAt: 1700000000000,
  desiredEndedAt: null,
} as const

describe('SessionRowSchema — canonical central projection', () => {
  it('accepts null and every canonical lastStatus value', () => {
    expect(SessionRowSchema.safeParse(VALID_ROW).success).toBe(true)
    for (const lastStatus of SESSION_LAST_STATUS_VALUES) {
      expect(
        SessionRowSchema.safeParse({
          ...VALID_ROW,
          lastStatus,
          lastStatusAt: 1700000001000,
        }).success,
        `lastStatus=${lastStatus} should be accepted`,
      ).toBe(true)
    }
  })

  it('rejects the removed Runtime-shaped status and endedAt fields', () => {
    expect(
      SessionRowSchema.safeParse({
        ...VALID_ROW,
        status: 'turn-error',
        endedAt: 1700000001000,
      }).success,
    ).toBe(true)
    expect(SessionRowSchema.safeParse({ ...VALID_ROW, lastStatus: 'turn-error' }).success).toBe(
      false,
    )
  })

  it('accepts desiredEndedAt as null or number without deriving lastStatus', () => {
    expect(SessionRowSchema.safeParse({ ...VALID_ROW, desiredEndedAt: null }).success).toBe(true)
    expect(
      SessionRowSchema.safeParse({
        ...VALID_ROW,
        desiredState: 'ended',
        desiredReason: 'close',
        desiredEndedAt: 1700000001000,
        lastStatus: 'idle',
        lastStatusAt: 1700000000000,
      }).success,
    ).toBe(true)
  })
})

describe('SessionStatusSchema — transient Runtime facts', () => {
  it('validates known Runtime facts and strips additive response fields', async () => {
    const { SessionStatusSchema } = await import('@/lib/schemas/sessions.js')
    expect(
      SessionStatusSchema.parse({
        sessionId: 11,
        runtimePresent: true,
        lastStatus: 'idle',
        workdir: '/tmp/exact cwd',
        checkpoint: {
          runtimeType: 'claude',
          runtimeSessionId: 'runtime-1',
          lastConsumedEventId: 12,
          taskId: 101,
          agentId: 21,
        },
      }),
    ).toEqual({
      sessionId: 11,
      runtimePresent: true,
      lastStatus: 'idle',
      workdir: '/tmp/exact cwd',
    })
    expect(
      SessionStatusSchema.parse({
        sessionId: 11,
        runtimePresent: false,
        lastStatus: 'ended',
        checkpoint: null,
        futureField: 'additive',
      }),
    ).toEqual({
      sessionId: 11,
      runtimePresent: false,
      lastStatus: 'ended',
    })
  })

  it('still rejects missing or invalid known Runtime facts', async () => {
    const { SessionStatusSchema } = await import('@/lib/schemas/sessions.js')
    expect(
      SessionStatusSchema.safeParse({
        sessionId: 11,
        runtimePresent: true,
        lastStatus: 'idle',
      }).success,
    ).toBe(false)
    expect(
      SessionStatusSchema.safeParse({
        sessionId: 11,
        runtimePresent: false,
        lastStatus: 'turn_running',
      }).success,
    ).toBe(false)
  })
})
