import { beforeEach, describe, expect, it, vi } from 'vitest'

const manager = vi.hoisted(() => ({
  start: vi.fn(),
  status: vi.fn(),
  cancel: vi.fn(),
}))

vi.mock('../../src/runtime/codebuddy/auth', () => ({
  getCodeBuddyAuthManager: () => manager,
}))

import {
  handleCodeBuddyAuthCancel,
  handleCodeBuddyAuthStart,
  handleCodeBuddyAuthStatus,
} from '../../src/handlers/codebuddy-auth'
import type { HandlerCtx } from '../../src/rpc'

const ctx = { requestId: 'request-auth' } as HandlerCtx
const attemptId = '11111111-1111-4111-8111-111111111111'

describe('CodeBuddy auth handlers', () => {
  beforeEach(() => vi.clearAllMocks())

  it('accepts only domestic and international environments', async () => {
    manager.start.mockResolvedValue({
      attemptId,
      authUrl: 'https://auth.example.test',
      expiresAt: 10,
    })

    await expect(
      handleCodeBuddyAuthStart(ctx, { attemptId, environment: 'internal' }),
    ).resolves.toMatchObject({ attemptId })
    await expect(
      handleCodeBuddyAuthStart(ctx, { attemptId, environment: 'external' }),
    ).resolves.toMatchObject({ attemptId })
    await expect(
      handleCodeBuddyAuthStart(ctx, { attemptId, environment: 'enterprise' }),
    ).rejects.toMatchObject({ code: 'InvalidParams' })
    expect(manager.start).toHaveBeenNthCalledWith(1, attemptId, 'internal')
    expect(manager.start).toHaveBeenNthCalledWith(2, attemptId, 'external')
  })

  it('returns status and cancellation without exposing SDK authentication data', async () => {
    manager.status.mockReturnValue({ status: 'succeeded' })
    manager.cancel.mockReturnValue(true)

    await expect(handleCodeBuddyAuthStatus(ctx, { attemptId })).resolves.toEqual({
      status: 'succeeded',
    })
    await expect(handleCodeBuddyAuthCancel(ctx, { attemptId })).resolves.toEqual({
      cancelled: true,
    })
  })

  it('rejects unknown or expired attempt IDs', async () => {
    manager.status.mockReturnValue(undefined)

    await expect(handleCodeBuddyAuthStatus(ctx, { attemptId })).rejects.toMatchObject({
      code: 'InvalidParams',
    })
  })
})
