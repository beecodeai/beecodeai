import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

const daemonRoot = fileURLToPath(new URL('../..', import.meta.url))
const verifyScripts = [
  'scripts/verify-pi-worker-resume.ts',
  'scripts/verify-pi-worker-runtime.ts',
  'scripts/verify-pi-worker-sigkill.ts',
  'scripts/verify-pi-e2e.ts',
]

const runtimeParameterizedScripts = [
  'scripts/verify-pi-worker-runtime.ts',
  'scripts/verify-pi-worker-sigkill.ts',
]

describe('Pi Worker verification scripts', () => {
  it('use the managed runtime factory rather than the removed Pi-only compatibility export', () => {
    for (const script of verifyScripts) {
      const source = readFileSync(`${daemonRoot}/${script}`, 'utf8')

      expect(source, script).toContain('createRuntimeWorkerSession')
      expect(source, script).not.toContain('createPiWorkerRuntimeSession')
    }
  })

  it('allow the real cgroup and SIGKILL verifiers to exercise both managed runtimes', () => {
    for (const script of runtimeParameterizedScripts) {
      const source = readFileSync(`${daemonRoot}/${script}`, 'utf8')

      expect(source, script).toContain('RUNTIME_WORKER_VERIFY_RUNTIME')
    }
  })

  it('look up scopes below the ResourceGuard sessions cgroup', () => {
    for (const script of runtimeParameterizedScripts) {
      const source = readFileSync(`${daemonRoot}/${script}`, 'utf8')

      expect(source, script).toContain("join(cgroupRoot, 'sessions', safeSessionId(sessionId))")
    }
  })

  it("uses each runtime's actual idle process count before asserting tool descendants", () => {
    const source = readFileSync(`${daemonRoot}/scripts/verify-pi-worker-runtime.ts`, 'utf8')

    // The verifier uses runtime-specific idle PID counts
    expect(source).toContain('runtimeType')
    expect(source).toContain('waitForPids')
  })

  it('routes the OpenCode verifier through the managed Worker chain, not a daemon-local runtime', () => {
    const source = readFileSync(`${daemonRoot}/scripts/verify-opencode.ts`, 'utf8')

    expect(source).toContain("RUNTIME_WORKER_VERIFY_RUNTIME = 'opencode'")
    expect(source).toContain("import('./verify-pi-worker-runtime')")
    expect(source).not.toContain('OpenCodeRuntime')
  })
})
