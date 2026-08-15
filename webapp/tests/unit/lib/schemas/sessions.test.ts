import { describe, expect, it } from 'vitest'
import { SESSION_LAST_STATUS_VALUES, SessionRowSchema } from '@/lib/schemas/sessions.js'

const VALID_ROW = {
  id: 'sess-1',
  taskId: 'task-1',
  agentId: 'agent-1',
  computerId: 'computer-1',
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
  it('requires exact workdir only for an active Runtime', async () => {
    const { SessionStatusSchema } = await import('@/lib/schemas/sessions.js')
    expect(
      SessionStatusSchema.parse({
        sessionId: 'session-1',
        runtimePresent: true,
        lastStatus: 'idle',
        workdir: '/tmp/exact cwd',
      }),
    ).toEqual({
      sessionId: 'session-1',
      runtimePresent: true,
      lastStatus: 'idle',
      workdir: '/tmp/exact cwd',
    })
    expect(
      SessionStatusSchema.safeParse({
        sessionId: 'session-1',
        runtimePresent: true,
        lastStatus: 'idle',
      }).success,
    ).toBe(false)
    expect(
      SessionStatusSchema.safeParse({
        sessionId: 'session-1',
        runtimePresent: false,
        lastStatus: 'ended',
        workdir: '/tmp/stale',
      }).success,
    ).toBe(false)
  })
})
