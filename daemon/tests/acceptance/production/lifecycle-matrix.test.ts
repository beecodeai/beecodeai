import { describe, expect, it } from 'vitest'
import {
  assertLifecycleMatrix,
  assertRuntimeLifecycleResults,
  LIFECYCLE_SCENARIOS,
  type LifecycleMatrix,
} from '../../../src/acceptance/production/lifecycle-matrix'
import { MANAGED_RUNTIME_TYPES } from '../../../src/runtime/managed-runtime-manifest'

function completeMatrix(): LifecycleMatrix {
  return Object.fromEntries(
    LIFECYCLE_SCENARIOS.map((scenario) => [scenario, true]),
  ) as LifecycleMatrix
}

describe('production lifecycle matrix', () => {
  it('requires every lifecycle scenario to be explicitly true', () => {
    const matrix = completeMatrix()

    expect(assertLifecycleMatrix(matrix)).toEqual(matrix)
  })

  it('rejects a missing or false scenario instead of inferring completion', () => {
    const matrix = completeMatrix()
    delete matrix.lazyResume

    expect(() => assertLifecycleMatrix(matrix)).toThrow('lazyResume')
    expect(() => assertLifecycleMatrix({ ...completeMatrix(), workerCrash: false })).toThrow(
      'workerCrash',
    )
  })

  it('rejects unknown fields so reports cannot silently drift', () => {
    expect(() =>
      assertLifecycleMatrix({ ...completeMatrix(), unverified: true } as LifecycleMatrix),
    ).toThrow('unverified')
  })

  it('requires one complete matrix for every canonical Runtime', () => {
    const results = MANAGED_RUNTIME_TYPES.map((runtimeType) => ({
      runtimeType,
      lifecycle: completeMatrix(),
    }))

    expect(assertRuntimeLifecycleResults(results)).toEqual(results)
    expect(() => assertRuntimeLifecycleResults(results.slice(1))).toThrow('exactly 9 runtimes')
    expect(() => assertRuntimeLifecycleResults([...results, results[0]!])).toThrow(
      'exactly 9 runtimes',
    )
    expect(assertRuntimeLifecycleResults([results[0]], ['claude'])).toEqual([results[0]])
  })
})
