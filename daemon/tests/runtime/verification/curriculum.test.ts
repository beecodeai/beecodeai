import { describe, expect, it, vi } from 'vitest'
import {
  RuntimeVerificationScenarioFailure,
  runRuntimeVerificationCurriculum,
} from '../../../src/runtime/verification/curriculum'
import { RuntimeVerificationFaultInjectionUnavailableError } from '../../../src/runtime/verification/host'
import { RUNTIME_VERIFICATION_SCENARIOS } from '../../../src/runtime/verification/report'

describe('runtime verification curriculum', () => {
  it('runs all six independent cases after a scenario failure', async () => {
    let nextTaskId = 1
    const createCaseWorkspace = vi.fn((name: string, num: number) => ({
      taskId: nextTaskId++,
      workdir: `/case/${name}`,
      name,
      num,
    }))
    const executeScenario = vi.fn(async ({ name }: { name: string }) => {
      if (name === 'open-first-turn') throw new Error('first failed')
      return { evidence: { name }, invariantViolations: [], cleanup: [] }
    })

    const result = await runRuntimeVerificationCurriculum({
      host: { createCaseWorkspace } as never,
      createNum: () => 1234,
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
        createCaseWorkspace: (name: string, num: number) => ({
          taskId: 1,
          workdir: `/case/${name}`,
          name,
          num,
        }),
      } as never,
      createNum: () => 1234,
      executeScenario,
    })

    expect(result.invariantViolations).toEqual(['duplicate canonical message'])
    expect(result.cleanupEvidence.verdict).toBe('residual')
    expect(result.cleanupEvidence.queries).toContainEqual({
      what: 'failed case scope removed',
      result: false,
    })
  })

  it('reports unavailable fault injection separately and continues the curriculum', async () => {
    const executeScenario = vi.fn(async ({ name }: { name: string }) => {
      if (name === 'resume-contract') {
        throw new RuntimeVerificationScenarioFailure(
          new RuntimeVerificationFaultInjectionUnavailableError('ownership unavailable'),
          { evidence: undefined, invariantViolations: [], cleanup: [] },
        )
      }
      return { evidence: { name }, invariantViolations: [], cleanup: [] }
    })

    const result = await runRuntimeVerificationCurriculum({
      host: {
        createCaseWorkspace: (name: string, num: number) => ({
          taskId: 1,
          workdir: `/case/${name}`,
          name,
          num,
        }),
      } as never,
      createNum: () => 1234,
      executeScenario,
    })

    expect(result.scenarios.find((scenario) => scenario.name === 'resume-contract')?.status).toBe(
      'unavailable',
    )
    expect(executeScenario).toHaveBeenCalledTimes(6)
  })

  it('keeps a post-injection cleanup error as failed', async () => {
    const executeScenario = vi.fn(async ({ name }: { name: string }) => {
      if (name === 'resume-contract') {
        throw new RuntimeVerificationScenarioFailure(
          new Error('reap failed after SIGKILL was delivered'),
          { evidence: undefined, invariantViolations: [], cleanup: [] },
        )
      }
      return { evidence: { name }, invariantViolations: [], cleanup: [] }
    })

    const result = await runRuntimeVerificationCurriculum({
      host: {
        createCaseWorkspace: (name: string, num: number) => ({
          taskId: 1,
          workdir: `/case/${name}`,
          name,
          num,
        }),
      } as never,
      createNum: () => 1234,
      executeScenario,
    })

    expect(result.scenarios.find((scenario) => scenario.name === 'resume-contract')?.status).toBe(
      'failed',
    )
  })

  it('uses a four-digit number for every independent case', async () => {
    const nums: number[] = []
    await runRuntimeVerificationCurriculum({
      host: {
        createCaseWorkspace: (name: string, num: number) => {
          nums.push(num)
          return { taskId: nums.length, workdir: `/case/${name}`, name, num }
        },
      } as never,
      executeScenario: async () => ({ evidence: {}, invariantViolations: [], cleanup: [] }),
    })

    expect(nums).toHaveLength(6)
    expect(nums.every((num) => Number.isInteger(num) && num >= 1000 && num <= 9999)).toBe(true)
  })

  it('uses a 60 second default timeout for each wait step', async () => {
    const executeScenario = vi.fn(async () => ({
      evidence: {},
      invariantViolations: [],
      cleanup: [],
    }))

    await runRuntimeVerificationCurriculum({
      host: {
        createCaseWorkspace: (name: string, num: number) => ({
          taskId: 1,
          workdir: `/case/${name}`,
          name,
          num,
        }),
      } as never,
      createNum: () => 1234,
      executeScenario,
    })

    expect(executeScenario).toHaveBeenCalledTimes(6)
    expect(executeScenario.mock.calls.every(([options]) => options.timeoutMs === 60_000)).toBe(true)
  })
})
