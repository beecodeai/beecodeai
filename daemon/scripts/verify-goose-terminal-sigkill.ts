/** Goose builtin shell SIGKILL matrix verifier entrypoint. */
import { strict as assert } from 'node:assert'
import { runGooseSigkillScenario, type SigkillTarget } from './goose-verify/sigkill-scenario'

const cgroupRoot = process.env.RUNTIME_WORKER_VERIFY_CGROUP_ROOT
assert(cgroupRoot, 'RUNTIME_WORKER_VERIFY_CGROUP_ROOT is required')
assert(cgroupRoot.startsWith('/sys/fs/cgroup/'), 'cgroup root must be below /sys/fs/cgroup')

const results: Array<{ target: SigkillTarget; ok: boolean; error?: string }> = []
for (const target of ['command', 'grandchild'] satisfies SigkillTarget[]) {
  try {
    await runGooseSigkillScenario(target, cgroupRoot)
    results.push({ target, ok: true })
  } catch (error) {
    results.push({
      target,
      ok: false,
      error: formatError(error),
    })
  }
}

const ok = results.every((result) => result.ok)
console.log(JSON.stringify({ ok, scenario: 'terminal-sigkill-matrix', results }, null, 2))
if (!ok) process.exitCode = 1

function formatError(error: unknown): string {
  if (error instanceof AggregateError) {
    return [error.message, ...error.errors.map(formatError)].join(': ')
  }
  return error instanceof Error ? error.message : String(error)
}
