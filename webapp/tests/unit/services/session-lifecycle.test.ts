import { describe, expect, it, vi } from 'vitest'
import {
  executeSessionLifecycleMutation,
  readComputerReachability,
} from '@/services/session-lifecycle.js'

function sdkError(code: string) {
  return Object.assign(new Error(code), { code })
}

describe('central Session lifecycle', () => {
  it('does not replay an OutcomeUnknown mutation and reconciles exactly once', async () => {
    const mutate = vi.fn().mockRejectedValue(sdkError('OutcomeUnknown'))
    const refreshSession = vi.fn().mockResolvedValue(undefined)
    const refreshReachability = vi.fn().mockResolvedValue(undefined)
    await expect(
      executeSessionLifecycleMutation({ mutate, refreshSession, refreshReachability }),
    ).resolves.toMatchObject({ kind: 'unknown' })
    expect(mutate).toHaveBeenCalledTimes(1)
    expect(refreshSession).toHaveBeenCalledTimes(1)
    expect(refreshReachability).toHaveBeenCalledTimes(1)
  })

  it('keeps an accepted operation result separate and then refreshes facts', async () => {
    const mutate = vi.fn().mockResolvedValue({ accepted: true })
    const refreshSession = vi.fn().mockResolvedValue(undefined)
    const refreshReachability = vi.fn().mockResolvedValue(undefined)
    await expect(
      executeSessionLifecycleMutation({ mutate, refreshSession, refreshReachability }),
    ).resolves.toEqual({ kind: 'accepted', result: { accepted: true } })
    expect(refreshSession).toHaveBeenCalledTimes(1)
    expect(refreshReachability).toHaveBeenCalledTimes(1)
  })

  it('maps reachability independently from Session projections', async () => {
    await expect(
      readComputerReachability(vi.fn().mockResolvedValue({ ok: true, computerId: 'computer-1' })),
    ).resolves.toBe('online')
    await expect(
      readComputerReachability(vi.fn().mockRejectedValue(sdkError('ComputerOffline'))),
    ).resolves.toBe('offline')
    await expect(
      readComputerReachability(vi.fn().mockRejectedValue(sdkError('ComputerDeleted'))),
    ).resolves.toBe('deleted')
    await expect(
      readComputerReachability(vi.fn().mockRejectedValue(sdkError('NetworkError'))),
    ).resolves.toBe('unknown')
  })
})
