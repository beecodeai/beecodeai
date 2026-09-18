/**
 * Claude concurrent Worker isolation verifier entrypoint.
 *
 * Requires an explicit delegated cgroup root. A missing or invalid root fails
 * loudly instead of silently skipping the cgroup isolation checks: the failure
 * report states that cgroup 隔离本轮未验收.
 *
 * Usage:
 *   RUNTIME_WORKER_VERIFY_CGROUP_ROOT=/sys/fs/cgroup/system.slice/beecodeai-daemon-v6.service \
 *     bun scripts/verify-claude-worker-isolation.ts
 */
import { runClaudeIsolationScenario } from './claude-verify/isolation-scenario'

const cgroupRoot = process.env.RUNTIME_WORKER_VERIFY_CGROUP_ROOT
if (!cgroupRoot) {
  console.error(
    JSON.stringify(
      {
        ok: false,
        cgroupIsolationVerified: false,
        skippedReason: 'RUNTIME_WORKER_VERIFY_CGROUP_ROOT is not set; cgroup 隔离本轮未验收',
      },
      null,
      2,
    ),
  )
  process.exit(1)
}
if (!cgroupRoot.startsWith('/sys/fs/cgroup/')) {
  console.error(
    JSON.stringify(
      {
        ok: false,
        cgroupIsolationVerified: false,
        skippedReason: `RUNTIME_WORKER_VERIFY_CGROUP_ROOT must be below /sys/fs/cgroup, got ${cgroupRoot}; cgroup 隔离本轮未验收`,
      },
      null,
      2,
    ),
  )
  process.exit(1)
}

try {
  await runClaudeIsolationScenario({ cgroupRoot })
} catch (error) {
  console.error(
    JSON.stringify(
      {
        ok: false,
        cgroupIsolationVerified: false,
        error: error instanceof Error ? (error.stack ?? error.message) : String(error),
      },
      null,
      2,
    ),
  )
  process.exit(1)
}
