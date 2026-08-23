/**
 * Goose loopback verifier entrypoint.
 *
 * The scenario uses a local Anthropic-compatible provider and a real managed
 * Goose Worker, then checks provider, ACP, Message Store, cgroup and teardown
 * evidence end to end.
 */
import { strict as assert } from 'node:assert'
import { runGooseLoopbackScenario } from './goose-verify/loopback-scenario'
import type { GooseLoopbackMode, GooseLoopbackTool } from './goose-verify/loopback-tool-fixture'

const cgroupRoot = process.env.RUNTIME_WORKER_VERIFY_CGROUP_ROOT
assert(cgroupRoot, 'RUNTIME_WORKER_VERIFY_CGROUP_ROOT is required')
assert(cgroupRoot.startsWith('/sys/fs/cgroup/'), 'cgroup root must be below /sys/fs/cgroup')

const mode: GooseLoopbackMode =
  process.env.GOOSE_LOOPBACK_MODE === 'failure' ? 'failure' : 'success'
const tool = (process.env.GOOSE_LOOPBACK_TOOL ?? 'shell') as GooseLoopbackTool
assert(
  ['shell', 'shell-timeout', 'shell-interrupt', 'shell-read', 'write', 'edit'].includes(tool),
  `Unsupported GOOSE_LOOPBACK_TOOL: ${tool}`,
)

await runGooseLoopbackScenario({ cgroupRoot, mode, tool })
