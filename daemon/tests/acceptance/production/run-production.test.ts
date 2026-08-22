import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { CommentCreateResultSchema } from '../../../src/acceptance/production/direct-endpoints'
import { LIFECYCLE_SCENARIOS } from '../../../src/acceptance/production/lifecycle-matrix'
import { ProductionRoundFailure } from '../../../src/acceptance/production/round'
import { runProduction } from '../../../src/acceptance/production/run-production'
import { MANAGED_RUNTIME_TYPES } from '../../../src/runtime/managed-runtime-manifest'

const options = {
  diagnosticOnly: false,
  envFile: '/secure/acceptance.env',
  runtime: null,
}

function completeLifecycle() {
  return Object.fromEntries(LIFECYCLE_SCENARIOS.map((scenario) => [scenario, true]))
}

describe('compiled production runner', () => {
  it('does not create rounds when artifact preflight fails', async () => {
    const runRounds = vi.fn()
    const reports: unknown[] = []
    const code = await runProduction(
      options,
      { ok: true },
      {
        artifactPreflight: async () => ({ ok: false, issues: [{ category: 'productionEntry' }] }),
        runRounds,
        writeReport: (report: unknown) => reports.push(report),
      },
    )
    expect(code).toBe(2)
    expect(runRounds).not.toHaveBeenCalled()
    expect(reports).toContainEqual(
      expect.objectContaining({ phase: 'artifactPreflight', ok: false }),
    )
  })

  it('accepts the canonical comment row returned by the compiled CLI', () => {
    expect(
      CommentCreateResultSchema.parse({
        id: 2,
        repoId: 1,
        taskId: 1,
        authorId: 1,
        authorType: 'agent',
        content: 'nonce',
        createdAt: 1,
        pullRequestLinks: [],
      }),
    ).toMatchObject({ id: 2, taskId: 1, content: 'nonce' })
    expect(() => CommentCreateResultSchema.parse({ eventId: 2 })).toThrow()
  })

  it('binds the Git fixture and repository contract to the explicit main branch', () => {
    const source = readFileSync(
      join(import.meta.dirname, '../../../src/acceptance/production/git-task.ts'),
      'utf8',
    )
    expect(source).toContain("['init', '--bare', '--initial-branch=main', remote]")
    expect(source).toContain("['init', '--initial-branch=main']")
    expect(source).toContain("['push', '-u', 'origin', 'main']")
    expect(source).toContain("branch: 'main'")
    expect(source).toContain(
      "join(daemonRoot, 'tasks', String(taskId), 'workdirs', String(agentId))",
    )
    expect(source).toMatch(
      /join\(daemonRoot, 'tasks', String\(taskId\), 'sessions', .*sessionId.*sqlite/,
    )
    expect(source).not.toContain('typeof item.workdir')
    expect(source).not.toContain('typeof item.storePath')
    expect(source).toContain("'Git Task message store'")
    const directEndpoints = readFileSync(
      join(import.meta.dirname, '../../../src/acceptance/production/direct-endpoints.ts'),
      'utf8',
    )
    expect(directEndpoints).toContain('z.object({ items: z.array(RuntimeInfoSchema) }).strict()')
  })
})

it('writes cleanup evidence and stops after a failed round', async () => {
  const reports: unknown[] = []
  const code = await runProduction(
    options,
    { ok: true },
    {
      artifactPreflight: async () => ({ ok: true, issues: [] }),
      runRound: async () => {
        throw new ProductionRoundFailure('codex failed', {
          round: 1,
          computerId: 248727,
          serverDatabaseName: 'beecodeai_test_rserver',
          daemonRoot: '/tmp/daemon',
          cleanupConfirmed: true,
          cleanupIssues: [],
        })
      },
      writeReport: (report: unknown) => reports.push(report),
    },
  )

  expect(code).toBe(1)
  expect(reports.at(-1)).toEqual({
    phase: 'productionRound',
    ok: false,
    error: 'codex failed',
    round: 1,
    computerId: 248727,
    serverDatabaseName: 'beecodeai_test_rserver',
    daemonRoot: '/tmp/daemon',
    cleanupConfirmed: true,
    cleanupIssues: [],
  })
})

it('fails closed after both rounds when any Runtime lifecycle scenario is unverified', async () => {
  const reports: unknown[] = []
  const lifecycle = Object.fromEntries(
    LIFECYCLE_SCENARIOS.map((scenario) => [scenario, scenario !== 'workerCrash']),
  )
  const code = await runProduction(
    options,
    { ok: true },
    {
      artifactPreflight: async () => ({ ok: true, issues: [] }),
      runRound: async (round) => ({
        round,
        computerId: 248727,
        serverDatabaseName: `beecodeai_test_round${round}`,
        daemonRoot: `/isolated/round-${round}/daemon`,
        cleanupConfirmed: true as const,
        cleanupIssues: [],
        operation: {
          runtimeSelfTests: {
            results: MANAGED_RUNTIME_TYPES.map((runtimeType) => ({ runtimeType, lifecycle })),
          },
          gitTask: null,
        },
      }),
      writeReport: (report: unknown) => reports.push(report),
    },
  )

  expect(code).toBe(1)
  expect(reports.at(-1)).toMatchObject({
    phase: 'lifecycleMatrix',
    ok: false,
    error: 'Lifecycle scenario was not verified: workerCrash',
  })
  expect(
    reports.filter((report) => (report as { phase?: string }).phase === 'productionRound'),
  ).toHaveLength(2)
})

it('completes a single-Runtime diagnostic without applying the formal nine-Runtime matrix', async () => {
  const reports: unknown[] = []
  const code = await runProduction(
    { diagnosticOnly: true, envFile: '/secure/acceptance.env', runtime: 'claude' },
    { ok: true },
    {
      artifactPreflight: async () => ({ ok: true, issues: [] }),
      runRound: async (round) => ({
        round,
        computerId: 248727,
        serverDatabaseName: 'beecodeai_test_diagnostic',
        daemonRoot: '/isolated/diagnostic/daemon',
        cleanupConfirmed: true as const,
        cleanupIssues: [],
        operation: {
          runtimeSelfTests: {
            results: [
              {
                runtimeType: 'claude',
                lifecycle: Object.fromEntries(
                  LIFECYCLE_SCENARIOS.map((scenario) => [
                    scenario,
                    ['startup', 'firstTurn', 'close'].includes(scenario),
                  ]),
                ),
              },
            ],
          },
          gitTasks: [],
        },
      }),
      writeReport: (report: unknown) => reports.push(report),
    },
  )

  expect(code).toBe(0)
  expect(reports.at(-1)).toEqual({ status: 'diagnostic-complete', diagnosticOnly: true })
})

it('requires a complete lifecycle matrix for the selected formal Runtime in both rounds', async () => {
  const reports: unknown[] = []
  const code = await runProduction(
    { diagnosticOnly: false, envFile: '/secure/acceptance.env', runtime: 'claude' },
    { ok: true },
    {
      artifactPreflight: async () => ({ ok: true, issues: [] }),
      runRound: async (round) => ({
        round,
        computerId: 248727,
        serverDatabaseName: `beecodeai_test_claude_${round}`,
        daemonRoot: `/isolated/claude-${round}/daemon`,
        cleanupConfirmed: true as const,
        cleanupIssues: [],
        operation: {
          runtimeSelfTests: {
            results: [{ runtimeType: 'claude', lifecycle: completeLifecycle() }],
          },
          gitTasks: [],
        },
      }),
      writeReport: (report: unknown) => reports.push(report),
    },
  )

  expect(code).toBe(0)
  expect(reports.at(-1)).toEqual({ status: 'acceptance-complete', diagnosticOnly: false })
  expect(
    reports.filter((report) => (report as { phase?: string }).phase === 'productionRound'),
  ).toHaveLength(2)
})
