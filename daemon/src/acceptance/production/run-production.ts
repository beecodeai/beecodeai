import { fileURLToPath } from 'node:url'
import { runArtifactPreflight } from './artifact-preflight'
import type { ProductionAcceptanceOptions } from './options.js'
import { createExecutionPlan } from './state'

const repositoryRoot = fileURLToPath(new URL('../../../../', import.meta.url))

export async function runProduction(
  options: ProductionAcceptanceOptions,
  sourceEvidence: { ok: boolean },
  {
    artifactPreflight = () => runArtifactPreflight(repositoryRoot),
    runRounds = async () => 2,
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
  writeReport({ status: 'rounds-pending', ...plan, phases: ['rounds'] })
  return runRounds(options)
}
