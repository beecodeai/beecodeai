import type { RuntimeResourceScope, ScopeCleanupOutcome } from './interface'

export const CGROUP_DRAIN_TIMEOUT_MS = 3_000

/**
 * Give the runtime's process tree a bounded chance to exit and reap children
 * before falling back to cgroup.kill. The caller remains responsible for any
 * lifecycle-specific error handling around scope.close().
 */
export async function drainAndCloseScope(
  scope: Pick<RuntimeResourceScope, 'waitUntilEmpty' | 'kill' | 'close'>,
): Promise<ScopeCleanupOutcome> {
  if (await scope.waitUntilEmpty(CGROUP_DRAIN_TIMEOUT_MS)) {
    await scope.close()
    return 'drained'
  }

  let outcome: ScopeCleanupOutcome = 'hard-kill-succeeded'
  let killError: unknown
  try {
    await scope.kill()
  } catch (error) {
    outcome = 'hard-kill-failed'
    killError = error
  }
  try {
    await scope.close()
  } catch (closeError) {
    if (killError !== undefined) {
      throw new AggregateError([killError, closeError], 'scope hard kill and close both failed')
    }
    throw closeError
  }
  return outcome
}
