import { MANAGED_RUNTIME_TYPES } from '../../../src/runtime/managed-runtime-manifest.ts'

export function createExecutionPlan({ diagnosticOnly, runtime }) {
  return {
    diagnosticOnly,
    phases: ['sourcePreflight', 'cleanBuild', 'artifactPreflight'],
    rounds: diagnosticOnly ? ['diagnostic'] : [1, 2],
    runtimes: diagnosticOnly ? [runtime] : MANAGED_RUNTIME_TYPES,
  }
}

export function assertFormalRoundResults(rounds) {
  if (rounds.length !== 2) throw new Error('Formal acceptance requires exactly two rounds')
  const identities = new Set()
  for (const round of rounds) {
    if (!round.ok || !round.cleanupConfirmed)
      throw new Error('Every formal round must succeed and clean up')
    if (
      round.runtimeTypes.length !== MANAGED_RUNTIME_TYPES.length ||
      !MANAGED_RUNTIME_TYPES.every((runtimeType) => round.runtimeTypes.includes(runtimeType))
    ) {
      throw new Error('Every formal round must include all managed runtimes')
    }
    for (const value of [round.serverDb, round.daemonRoot, round.gitRemote]) {
      if (identities.has(value)) throw new Error('Formal rounds require distinct clean identities')
      identities.add(value)
    }
  }
}
