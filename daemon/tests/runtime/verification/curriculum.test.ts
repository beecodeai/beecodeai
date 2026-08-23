import { describe, expect, it, vi } from 'vitest'
import {
  RuntimeVerificationScenarioFailure,
  runRuntimeVerificationCurriculum,
} from '../../../src/runtime/verification/curriculum'
import { RUNTIME_VERIFICATION_SCENARIOS } from '../../../src/runtime/verification/report'

describe('runtime verification curriculum', () => {
  it('runs all six independent cases after a scenario failure', async () => {
    let nextTaskId = 1
    const createCaseWorkspace = vi.fn((name: string, nonce: string) => ({
      taskId: nextTaskId++,
      workdir: `/case/${name}`,
      name,
      nonce,
    }))
    const executeScenario = vi.fn(async ({ name }: { name: string }) => {
      if (name === 'open-first-turn') throw new Error('first failed')
      return { evidence: { name }, invariantViolations: [], cleanup: [] }
    })

    const result = await runRuntimeVerificationCurriculum({
      host: { createCaseWorkspace } as never,
      createNonce: (name) => `nonce-${name}`,
      executeScenario,
      now: (() => {
        let value = 100
        return () => value++
      })(),
    })

    expect(executeScenario).toHaveBeenCalledTimes(6)
    expect(result.scenarios.map((scenario) => scenario.name)).toEqual(
      RUNTIME_VERIFICATION_SCENARIOS,
    )
    expect(result.scenarios.map((scenario) => scenario.status)).toEqual([
      'failed',
      'passed',
      'passed',
      'passed',
      'passed',
      'passed',
    ])
    expect(new Set(createCaseWorkspace.mock.results.map(({ value }) => value.taskId)).size).toBe(6)
    expect(result.scenarios[0].evidence).toEqual({ error: 'first failed' })
  })

  it('retains invariant and cleanup evidence from a failed case', async () => {
    const executeScenario = vi.fn(async ({ name }: { name: string }) => {
      if (name === 'open-first-turn') {
        throw new RuntimeVerificationScenarioFailure(new Error('failed after cleanup'), {
          evidence: undefined,
          invariantViolations: ['duplicate canonical message'],
          cleanup: [
            {
              kind: 'cgroup',
              queries: [{ what: 'failed case scope removed', result: false }],
              verdict: 'residual',
            },
          ],
        })
      }
      return { evidence: { name }, invariantViolations: [], cleanup: [] }
    })

    const result = await runRuntimeVerificationCurriculum({
      host: {
        createCaseWorkspace: (name: string, nonce: string) => ({
          taskId: 1,
          workdir: `/case/${name}`,
          name,
          nonce,
        }),
      } as never,
      createNonce: (name) => `nonce-${name}`,
      executeScenario,
    })

    expect(result.invariantViolations).toEqual(['duplicate canonical message'])
    expect(result.cleanupEvidence.verdict).toBe('residual')
    expect(result.cleanupEvidence.queries).toContainEqual({
      what: 'failed case scope removed',
      result: false,
    })
  })
})
