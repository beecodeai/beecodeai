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

describe('Pi Worker verification scripts', () => {
  it('use the managed runtime factory rather than the removed Pi-only compatibility export', () => {
    for (const script of verifyScripts) {
      const source = readFileSync(`${daemonRoot}/${script}`, 'utf8')

      expect(source, script).toContain('createRuntimeWorkerSession')
      expect(source, script).not.toContain('createPiWorkerRuntimeSession')
    }
  })
})
