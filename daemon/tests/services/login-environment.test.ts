import { describe, expect, test, vi } from 'vitest'
import {
  type LoginEnvironmentFingerprint,
  LoginEnvironmentManager,
} from '../../src/services/login-environment'

function fingerprint(value: string): LoginEnvironmentFingerprint {
  return { value }
}

describe('LoginEnvironmentManager', () => {
  test('deduplicates concurrent collection for the same agent workdir key', async () => {
    let release: (() => void) | undefined
    const collect = vi.fn(
      () =>
        new Promise<Record<string, string>>((resolve) => {
          release = () => resolve({ PATH: '/login/bin' })
        }),
    )
    const manager = new LoginEnvironmentManager({
      collect,
      fingerprint: () => fingerprint('stable'),
    })

    const first = manager.getAgentWorkdir(7, 8, '/workdir')
    const second = manager.getAgentWorkdir(7, 8, '/workdir')
    expect(collect).toHaveBeenCalledTimes(1)
    release?.()

    await expect(Promise.all([first, second])).resolves.toEqual([
      { PATH: '/login/bin' },
      { PATH: '/login/bin' },
    ])
  })

  test('refreshes when the startup fingerprint changes and never falls back after failure', async () => {
    let current = fingerprint('one')
    const collect = vi
      .fn<() => Promise<Record<string, string>>>()
      .mockResolvedValueOnce({ PATH: '/one' })
      .mockRejectedValueOnce(new Error('collector failed'))
    const manager = new LoginEnvironmentManager({
      collect,
      fingerprint: () => current,
    })

    await expect(manager.getRepo(3, '/repo')).resolves.toEqual({ PATH: '/one' })
    current = fingerprint('two')
    await expect(manager.getRepo(3, '/repo')).rejects.toThrow('collector failed')
    expect(collect).toHaveBeenCalledTimes(2)
  })

  test('does not share snapshots between repo and agent-workdir scopes', async () => {
    const collect = vi
      .fn<() => Promise<Record<string, string>>>()
      .mockResolvedValueOnce({ PATH: '/repo' })
      .mockResolvedValueOnce({ PATH: '/agent' })
    const manager = new LoginEnvironmentManager({
      collect,
      fingerprint: () => fingerprint('stable'),
    })

    await expect(manager.getRepo(3, '/same')).resolves.toEqual({ PATH: '/repo' })
    await expect(manager.getAgentWorkdir(7, 8, '/same')).resolves.toEqual({ PATH: '/agent' })
    expect(collect).toHaveBeenCalledTimes(2)
  })
})
