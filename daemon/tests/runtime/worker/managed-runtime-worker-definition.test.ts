import { describe, expect, it } from 'vitest'
import { MANAGED_RUNTIME_TYPES } from '../../../src/runtime/managed-runtime-manifest'
import {
  type ManagedRuntimeWorkerDefinition,
  managedRuntimeWorkerDefinitions,
} from '../../../src/runtime/worker/runtime-worker-definition'

describe('ManagedRuntimeWorkerDefinition registry', () => {
  it('provides exactly one host/Worker definition for every managed Runtime', () => {
    expect(Object.keys(managedRuntimeWorkerDefinitions).sort()).toEqual(
      [...MANAGED_RUNTIME_TYPES].sort(),
    )

    for (const runtimeType of MANAGED_RUNTIME_TYPES) {
      const definition: ManagedRuntimeWorkerDefinition =
        managedRuntimeWorkerDefinitions[runtimeType]
      expect(definition.runtimeType).toBe(runtimeType)
      expect(definition.buildStartConfig).toEqual(expect.any(Function))
      expect(definition.load).toEqual(expect.any(Function))
    }
  })
})
