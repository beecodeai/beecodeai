import {
  type ManagedRuntimeType,
  REQUIRED_MANAGED_RUNTIME_TYPES,
} from '../../runtime/managed-runtime-manifest'
import type { ProductionAcceptanceOptions } from './options'

export function createExecutionPlan({ diagnosticOnly, runtime }: ProductionAcceptanceOptions) {
  return {
    diagnosticOnly,
    phases: ['sourcePreflight', 'cleanBuild', 'artifactPreflight'],
    rounds: diagnosticOnly ? ['diagnostic'] : [1, 2],
    runtimes: diagnosticOnly ? [runtime] : REQUIRED_MANAGED_RUNTIME_TYPES,
  }
}

interface FormalRoundResult {
  ok: boolean
  cleanupConfirmed: boolean
  runtimeTypes: ManagedRuntimeType[]
  serverDatabaseName: string
  daemonRoot: string
  gitRemote: string
}

export function assertFormalRoundResults(rounds: FormalRoundResult[]): void {
  if (rounds.length !== 2) throw new Error('Formal acceptance requires exactly two rounds')
  const identities = new Set<string>()
  for (const round of rounds) {
    if (!round.ok || !round.cleanupConfirmed)
      throw new Error('Every formal round must succeed and clean up')
    if (
      round.runtimeTypes.length !== REQUIRED_MANAGED_RUNTIME_TYPES.length ||
      !REQUIRED_MANAGED_RUNTIME_TYPES.every((runtimeType) =>
        round.runtimeTypes.includes(runtimeType),
      )
    ) {
      throw new Error('Every formal round must include all required runtimes')
    }
    for (const value of [round.serverDatabaseName, round.daemonRoot, round.gitRemote]) {
      if (identities.has(value)) throw new Error('Formal rounds require distinct clean identities')
      identities.add(value)
    }
  }
}
