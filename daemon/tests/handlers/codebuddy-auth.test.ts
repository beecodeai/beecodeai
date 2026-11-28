import { beforeEach, describe, expect, it, vi } from 'vitest'

const manager = vi.hoisted(() => ({
  start: vi.fn(),
  status: vi.fn(),
  cancel: vi.fn(),
  logout: vi.fn(),
}))

vi.mock('../../src/runtime/codebuddy/auth', () => ({
  getCodeBuddyAuthManager: () => manager,
}))

import {
  handleCodeBuddyAuthCancel,
  handleCodeBuddyAuthLogout,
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
      linkExpiresAt: 5,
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
  it('returns the link expiry and the Chinese reason with its raw detail', async () => {
    manager.status.mockReturnValue({
      status: 'failed',
      linkExpiresAt: 123,
      error: 'CodeBuddy 登录未完成，请重试',
      errorDetail: 'Authentication failed',
    })

    await expect(handleCodeBuddyAuthStatus(ctx, { attemptId })).resolves.toEqual({
      status: 'failed',
      linkExpiresAt: 123,
      error: 'CodeBuddy 登录未完成，请重试',
      errorDetail: 'Authentication failed',
    })
  })

  it('logs out through the manager and reports whether the session is gone', async () => {
    manager.logout.mockResolvedValue(true)
    await expect(handleCodeBuddyAuthLogout(ctx, {})).resolves.toEqual({ loggedOut: true })

    manager.logout.mockResolvedValue(false)
    await expect(handleCodeBuddyAuthLogout(ctx, {})).resolves.toEqual({ loggedOut: false })
  })

  it('surfaces logout failures instead of reporting success', async () => {
    manager.logout.mockRejectedValue(new Error('CLI exited'))

    await expect(handleCodeBuddyAuthLogout(ctx, {})).rejects.toMatchObject({
      message: 'CLI exited',
    })
  })
})
