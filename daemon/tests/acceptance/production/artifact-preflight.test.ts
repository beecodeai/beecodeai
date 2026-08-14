import { describe, expect, it } from 'vitest'
import { runArtifactPreflight } from '../../../src/acceptance/production/artifact-preflight'
import { MANAGED_RUNTIME_TYPES } from '../../../src/runtime/managed-runtime-manifest'

describe('production artifact preflight', () => {
  it('derives all compiled runtime entries from the canonical manifest', async () => {
    const result = await runArtifactPreflight('/repo', { isFile: async () => true })
    expect(result.ok).toBe(true)
    expect(result.runtimes.map(({ runtimeType }) => runtimeType)).toEqual(MANAGED_RUNTIME_TYPES)
    expect(result.runtimes.every(({ path }) => path.endsWith('.js'))).toBe(true)
  })

  it('fails closed with the owning runtime when a compiled adapter is missing', async () => {
    const result = await runArtifactPreflight('/repo', {
      isFile: async (path: string) => !path.includes('/runtime/mimo/worker-adapter.js'),
    })
    expect(result.ok).toBe(false)
    expect(result.issues).toContainEqual(
      expect.objectContaining({ category: 'runtimeArtifact', runtimeType: 'mimocode' }),
    )
  })
})
