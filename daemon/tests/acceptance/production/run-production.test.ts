import { describe, expect, it, vi } from 'vitest'
import { runProduction } from '../../../src/acceptance/production/run-production'

const options = {
  diagnosticOnly: false,
  envFile: '/secure/acceptance.env',
  runtime: null,
}

describe('compiled production runner', () => {
  it('does not create rounds when artifact preflight fails', async () => {
    const runRounds = vi.fn()
    const reports: unknown[] = []
    const code = await runProduction(
      options,
      { ok: true },
      {
        artifactPreflight: async () => ({ ok: false, issues: [{ category: 'productionEntry' }] }),
        runRounds,
        writeReport: (report: unknown) => reports.push(report),
      },
    )
    expect(code).toBe(2)
    expect(runRounds).not.toHaveBeenCalled()
    expect(reports).toContainEqual(
      expect.objectContaining({ phase: 'artifactPreflight', ok: false }),
    )
  })
})
