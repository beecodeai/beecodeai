import { describe, expect, it } from 'vitest'
import {
  assertFormalRoundResults,
  createExecutionPlan,
} from '../../../src/acceptance/production/state'
import { REQUIRED_MANAGED_RUNTIME_TYPES } from '../../../src/runtime/managed-runtime-manifest'

describe('production acceptance execution state', () => {
  it('plans build gates before exactly two independent formal rounds', () => {
    expect(createExecutionPlan({ diagnosticOnly: false, runtime: null })).toEqual({
      diagnosticOnly: false,
      phases: ['sourcePreflight', 'cleanBuild', 'artifactPreflight'],
      rounds: [1, 2],
      runtimes: REQUIRED_MANAGED_RUNTIME_TYPES,
    })
    expect(createExecutionPlan({ diagnosticOnly: false, runtime: 'claude' })).toEqual({
      diagnosticOnly: false,
      phases: ['sourcePreflight', 'cleanBuild', 'artifactPreflight'],
      rounds: [1, 2],
      runtimes: ['claude'],
    })
  })

  it('keeps diagnostic execution outside the formal two-round result', () => {
    expect(createExecutionPlan({ diagnosticOnly: true, runtime: 'pi' })).toEqual({
      diagnosticOnly: true,
      phases: ['sourcePreflight', 'cleanBuild', 'artifactPreflight'],
      rounds: ['diagnostic'],
      runtimes: ['pi'],
    })
  })

  it('requires two successful rounds with distinct clean identities and all nine required runtimes', () => {
    const complete = (round: number) => ({
      round,
      ok: true,
      serverDatabaseName: `beecodeai_test_r${round}`,
      daemonRoot: `/tmp/daemon-${round}`,
      gitRemote: `/tmp/remote-${round}.git`,
      runtimeTypes: [...REQUIRED_MANAGED_RUNTIME_TYPES],
      cleanupConfirmed: true,
    })
    expect(() => assertFormalRoundResults([complete(1), complete(2)])).not.toThrow()
    expect(() => assertFormalRoundResults([complete(1)])).toThrow(/exactly two/)
    expect(() => assertFormalRoundResults([complete(1), complete(1)])).toThrow(/distinct/)
    expect(() =>
      assertFormalRoundResults([
        complete(1),
        { ...complete(2), runtimeTypes: REQUIRED_MANAGED_RUNTIME_TYPES.slice(0, -1) },
      ]),
    ).toThrow(/all required runtimes/)
  })
})
