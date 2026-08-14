import { describe, expect, it, vi } from 'vitest'
import { ProductionRoundFailure } from '../../../src/acceptance/production/round'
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

it('writes cleanup evidence and stops after a failed round', async () => {
  const reports: unknown[] = []
  const code = await runProduction(
    options,
    { ok: true },
    {
      artifactPreflight: async () => ({ ok: true, issues: [] }),
      runRound: async () => {
        throw new ProductionRoundFailure('codex failed', {
          round: 1,
          computerId: 'computer-1',
          serverDb: '/tmp/server.db',
          daemonRoot: '/tmp/daemon',
          cleanupConfirmed: true,
          cleanupIssues: [],
        })
      },
      writeReport: (report: unknown) => reports.push(report),
    },
  )

  expect(code).toBe(1)
  expect(reports.at(-1)).toEqual({
    phase: 'runtimeSelfTests',
    ok: false,
    error: 'codex failed',
    round: 1,
    computerId: 'computer-1',
    serverDb: '/tmp/server.db',
    daemonRoot: '/tmp/daemon',
    cleanupConfirmed: true,
    cleanupIssues: [],
  })
})
