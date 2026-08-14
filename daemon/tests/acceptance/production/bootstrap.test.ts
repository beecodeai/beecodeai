import { describe, expect, it, vi } from 'vitest'
import { runBootstrap } from '../../../bin/acceptance-production.mjs'

const formalArgs = ['--acceptance-env-file=/secure/acceptance.env']

describe('production acceptance bootstrap ordering', () => {
  it('runs source preflight, one clean build, then the compiled runner', async () => {
    const order: string[] = []
    const sourceEvidence = { ok: true, credentials: [], requirements: [], issues: [] }
    const result = await runBootstrap(formalArgs, {
      sourcePreflight: async () => {
        order.push('sourcePreflight')
        return sourceEvidence
      },
      cleanBuild: async () => order.push('cleanBuild'),
      launchCompiled: async (_options: unknown, evidence: unknown) => {
        order.push('artifactPreflight')
        expect(evidence).toBe(sourceEvidence)
        return 0
      },
      writeReport: () => undefined,
    })

    expect(result).toBe(0)
    expect(order).toEqual(['sourcePreflight', 'cleanBuild', 'artifactPreflight'])
  })

  it('does not delete dist, build, create run roots, or launch products after source preflight failure', async () => {
    const cleanBuild = vi.fn()
    const launchCompiled = vi.fn()
    const result = await runBootstrap(formalArgs, {
      sourcePreflight: async () => ({
        ok: false,
        credentials: [],
        requirements: [],
        issues: [{ category: 'runtime', runtimeType: 'goose', required: 'goose' }],
      }),
      cleanBuild,
      launchCompiled,
      writeReport: () => undefined,
    })

    expect(result).toBe(2)
    expect(cleanBuild).not.toHaveBeenCalled()
    expect(launchCompiled).not.toHaveBeenCalled()
  })
})
