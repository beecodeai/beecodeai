import { fileURLToPath } from 'node:url'
import { runArtifactPreflight } from './artifact-preflight'
import type { ProductionAcceptanceOptions } from './options.js'
import { runReadinessRound } from './round'
import { createExecutionPlan } from './state'

const repositoryRoot = fileURLToPath(new URL('../../../../', import.meta.url))

export async function runProduction(
  options: ProductionAcceptanceOptions,
  sourceEvidence: { ok: boolean },
  {
    artifactPreflight = () => runArtifactPreflight(repositoryRoot),
    runRounds,
    writeReport = (report: unknown) => process.stderr.write(`${JSON.stringify(report)}\n`),
  }: {
    artifactPreflight?: () => Promise<{ ok: boolean; issues: unknown[] }>
    runRounds?: (options: ProductionAcceptanceOptions) => Promise<number>
    writeReport?: (report: unknown) => void
  } = {},
): Promise<number> {
  if (!sourceEvidence.ok) throw new Error('Compiled runner requires successful source preflight')
  const artifactEvidence = await artifactPreflight()
  writeReport({ phase: 'artifactPreflight', ...artifactEvidence })
  if (!artifactEvidence.ok) return 2
  const plan = createExecutionPlan(options)
  writeReport({ status: 'rounds-starting', ...plan, phases: ['rounds'] })
  if (runRounds) return runRounds(options)
  const rounds = options.diagnosticOnly ? [1] : [1, 2]
  for (const round of rounds) {
    const evidence = await runReadinessRound(round)
    writeReport({ phase: 'processReadiness', ...evidence })
  }
  writeReport({ status: 'runtime-self-tests-pending', diagnosticOnly: options.diagnosticOnly })
  return 2
}
