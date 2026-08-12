import { describe, expect, expectTypeOf, it } from 'vitest'
import {
  assertManagedRuntimeType,
  isManagedRuntimeType,
  MANAGED_RUNTIME_MANIFEST,
  MANAGED_RUNTIME_TYPES,
  type ManagedRuntimeType,
} from '../../src/runtime/managed-runtime-manifest'

const EXPECTED_RUNTIME_TYPES = [
  'claude',
  'codex',
  'opencode',
  'codebuddy',
  'goose',
  'mimocode',
  'qwencode',
  'kimicode',
  'pi',
] as const

describe('managed runtime manifest', () => {
  it('contains exactly the nine managed runtimes', () => {
    expect(MANAGED_RUNTIME_TYPES).toEqual(EXPECTED_RUNTIME_TYPES)
    expect(Object.keys(MANAGED_RUNTIME_MANIFEST)).toEqual(EXPECTED_RUNTIME_TYPES)
  })

  it('keeps the runtime tuple and ManagedRuntimeType union aligned', () => {
    expectTypeOf<(typeof MANAGED_RUNTIME_TYPES)[number]>().toEqualTypeOf<ManagedRuntimeType>()
  })

  it.each(EXPECTED_RUNTIME_TYPES)('recognizes managed runtime %s', (runtimeType) => {
    expect(isManagedRuntimeType(runtimeType)).toBe(true)
    expect(() => assertManagedRuntimeType(runtimeType)).not.toThrow()
  })

  it('rejects unknown runtimes with the runtime value in the error', () => {
    expect(isManagedRuntimeType('future-runtime')).toBe(false)
    expect(() => assertManagedRuntimeType('future-runtime')).toThrow(/future-runtime/)
  })
})
