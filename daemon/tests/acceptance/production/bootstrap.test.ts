import { describe, expect, it, vi } from 'vitest'
import * as productionBootstrap from '../../../bin/acceptance-production.mjs'

const { runBootstrap } = productionBootstrap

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

  it('flushes the final report before terminating the CLI with the runner exit code', async () => {
    const cli = (
      productionBootstrap as unknown as {
        runProductionAcceptanceCli?: (
          args: string[],
          dependencies: {
            run: (args: string[]) => Promise<number>
            flushStderr: () => Promise<void>
            exit: (code: number) => void
          },
        ) => Promise<void>
      }
    ).runProductionAcceptanceCli
    expect(cli).toBeTypeOf('function')
    const order: string[] = []

    await cli!(formalArgs, {
      run: async () => {
        order.push('run')
        return 1
      },
      flushStderr: async () => {
        order.push('flush')
      },
      exit: (code) => order.push(`exit:${code}`),
    })

    expect(order).toEqual(['run', 'flush', 'exit:1'])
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
