import { describe, expect, it, vi } from 'vitest'
import { resolveRuntimeVerificationDaemonIdentity } from '../../../src/runtime/verification/target'

describe('Runtime verification target identity', () => {
  it('binds a production report to the embedded daemon build and full Git SHA', () => {
    const resolveSource = vi.fn()

    expect(
      resolveRuntimeVerificationDaemonIdentity({
        buildId: '20260823150000-b63117124298',
        buildGitSha: 'b63117124298abcdef0123456789abcdef012345',
        resolveSource,
      }),
    ).toEqual({
      kind: 'build',
      buildId: '20260823150000-b63117124298',
      gitSha: 'b63117124298abcdef0123456789abcdef012345',
    })
    expect(resolveSource).not.toHaveBeenCalled()
  })

  it('binds a workspace run to its source SHA and dirty state', () => {
    expect(
      resolveRuntimeVerificationDaemonIdentity({
        buildId: undefined,
        buildGitSha: undefined,
        resolveSource: () => ({ gitSha: 'source-sha', dirty: true }),
      }),
    ).toEqual({ kind: 'source', gitSha: 'source-sha', dirty: true })
  })

  it('rejects a production build missing its embedded full Git SHA', () => {
    expect(() =>
      resolveRuntimeVerificationDaemonIdentity({
        buildId: '20260823150000-b63117124298',
        buildGitSha: undefined,
        resolveSource: () => ({ gitSha: 'source-sha', dirty: false }),
      }),
    ).toThrow(/Git SHA/)
  })
})
