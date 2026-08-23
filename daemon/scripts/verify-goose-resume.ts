/** Goose session/load replay and Worker resume verifier. */
import { strict as assert } from 'node:assert'
import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { runGooseResumeScenario } from './goose-verify/resume-scenario'

const cgroupRoot = process.env.RUNTIME_WORKER_VERIFY_CGROUP_ROOT
assert(cgroupRoot, 'RUNTIME_WORKER_VERIFY_CGROUP_ROOT is required')
assert(cgroupRoot.startsWith('/sys/fs/cgroup/'), 'cgroup root must be below /sys/fs/cgroup')

mkdirSync(join(process.cwd(), 'tmp'), { recursive: true })
const tempRoot = mkdtempSync(join(process.cwd(), 'tmp', 'goose-resume-'))
process.env.BEECODEAI_DIR = tempRoot

try {
  const result = await runGooseResumeScenario({
    cgroupRoot,
    sessionId: process.pid * 10 + 3,
    taskId: process.pid * 10 + 4,
    tempRoot,
    uniqueOutput: `goose-resume-${randomUUID().slice(0, 8)}`,
  })
  console.log(JSON.stringify(result))
} finally {
  assert(
    !existsSync(join(cgroupRoot, 'sessions', String(process.pid * 10 + 3))),
    'Session cgroup remains after resume verification',
  )
  rmSync(tempRoot, { recursive: true, force: true })
}
