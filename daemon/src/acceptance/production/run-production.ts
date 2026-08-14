import { fileURLToPath } from 'node:url'
import { runArtifactPreflight } from './artifact-preflight'
import type { ProductionAcceptanceOptions } from './options.js'
import { ProductionRoundFailure, runProductionRound, serverRpc } from './round'
import { loadAcceptanceProviderProfiles, runManagedRuntimeSelfTests } from './runtime-self-tests'
import { createExecutionPlan } from './state'

const repositoryRoot = fileURLToPath(new URL('../../../../', import.meta.url))

export async function runProduction(
  options: ProductionAcceptanceOptions,
  sourceEvidence: { ok: boolean },
  {
    artifactPreflight = () => runArtifactPreflight(repositoryRoot),
    runRounds,
    runRound = runProductionRound,
    writeReport = (report: unknown) => process.stderr.write(`${JSON.stringify(report)}\n`),
  }: {
    artifactPreflight?: () => Promise<{ ok: boolean; issues: unknown[] }>
    runRounds?: (options: ProductionAcceptanceOptions) => Promise<number>
    runRound?: typeof runProductionRound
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
  const runtimeTypes = plan.runtimes.filter((runtimeType) => runtimeType !== null)
  for (const round of rounds) {
    try {
      const evidence = await runRound(round, async ({ serverUrl, computerId }) => {
        const profiles = await loadAcceptanceProviderProfiles(options.envFile)
        return runManagedRuntimeSelfTests({
          serverUrl,
          computerId,
          runtimeTypes,
          profiles,
          rpc: serverRpc,
        })
      })
      writeReport({ phase: 'runtimeSelfTests', ok: true, ...evidence })
    } catch (error) {
      if (error instanceof ProductionRoundFailure) {
        writeReport({
          phase: 'runtimeSelfTests',
          ok: false,
          error: error.message,
          ...error.evidence,
        })
        return 1
      }
      throw error
    }
  }
  writeReport({ status: 'git-task-pending', diagnosticOnly: options.diagnosticOnly })
  return 2
}
