import { fileURLToPath } from 'node:url'
import { runArtifactPreflight } from './artifact-preflight'
import { runMinimalGitTask } from './git-task'
import { assertCompleteRuntimeLifecycleResults } from './lifecycle-matrix.js'
import type { ProductionAcceptanceOptions } from './options.js'
import { ProductionRoundFailure, runProductionRound, serverRpc } from './round'
import { loadAcceptanceProviderProfiles, runManagedRuntimeSelfTests } from './runtime-self-tests'
import { createExecutionPlan } from './state'

const repositoryRoot = fileURLToPath(new URL('../../../../', import.meta.url))

export async function runProduction(
  options: ProductionAcceptanceOptions,
  sourceEvidence: { ok: boolean },
  {
    artifactPreflight = () =>
      runArtifactPreflight(repositoryRoot, {
        daemonExecutable: process.env.BEECODEAI_ACCEPTANCE_DAEMON_EXECUTABLE,
      }),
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
  const lifecycleResultsByRound: unknown[] = []
  for (const round of rounds) {
    try {
      const evidence = await runRound(
        round,
        async ({ serverUrl, computerId, isolation, requestFacts, restartDaemon }) => {
          const profiles = await loadAcceptanceProviderProfiles(options.envFile)
          const runtimeSelfTests = await runManagedRuntimeSelfTests({
            serverUrl,
            computerId,
            runtimeTypes,
            profiles,
            rpc: serverRpc,
            performSelfTest: options.diagnosticOnly,
          })
          const gitTasks = []
          if (!options.diagnosticOnly) {
            for (const result of runtimeSelfTests.results) {
              let gitTask: Awaited<ReturnType<typeof runMinimalGitTask>>
              try {
                gitTask = await runMinimalGitTask({
                  round,
                  runtimeType: result.runtimeType,
                  serverUrl,
                  isolationRoot: isolation.root,
                  agentId: result.agentId,
                  requestFacts,
                  rpc: serverRpc,
                  restartDaemon,
                })
              } catch (error) {
                const detail = error instanceof Error ? error.message : String(error)
                throw new Error(`${result.runtimeType} Git Task failed: ${detail}`, {
                  cause: error,
                })
              }
              result.lifecycle.startup = gitTask.turnCompleted
              result.lifecycle.firstTurn = gitTask.turnCompleted
              result.lifecycle.multiTurn = gitTask.multiTurnConfirmed
              result.lifecycle.toolCall = gitTask.toolCallConfirmed
              result.lifecycle.interrupt = gitTask.interruptConfirmed
              result.lifecycle.lazyResume = gitTask.lazyResumeConfirmed
              result.lifecycle.workerCrash = gitTask.workerCrashConfirmed
              result.lifecycle.daemonCrash = gitTask.daemonCrashConfirmed
              result.lifecycle.close = gitTask.terminalClosed
              result.lifecycle.zeroResidual = gitTask.cleanupConfirmed
              gitTasks.push({ runtimeType: result.runtimeType, ...gitTask })
            }
          }
          return { runtimeSelfTests, gitTasks }
        },
      )
      lifecycleResultsByRound.push(evidence.operation.runtimeSelfTests.results)
      writeReport({ phase: 'productionRound', ok: true, ...evidence })
    } catch (error) {
      if (error instanceof ProductionRoundFailure) {
        writeReport({
          phase: 'productionRound',
          ok: false,
          error: error.message,
          ...error.evidence,
        })
        return 1
      }
      throw error
    }
  }
  if (!options.diagnosticOnly) {
    try {
      for (const lifecycleResults of lifecycleResultsByRound)
        assertCompleteRuntimeLifecycleResults(lifecycleResults, runtimeTypes)
    } catch (error) {
      writeReport({
        phase: 'lifecycleMatrix',
        ok: false,
        error: error instanceof Error ? error.message : String(error),
        rounds: lifecycleResultsByRound,
      })
      return 1
    }
  }
  writeReport({
    status: options.diagnosticOnly ? 'diagnostic-complete' : 'acceptance-complete',
    diagnosticOnly: options.diagnosticOnly,
  })
  return 0
}
