import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { CommentCreateResultSchema } from '../../../src/acceptance/production/direct-endpoints'
import { ProductionRoundFailure } from '../../../src/acceptance/production/round'
import { runProduction } from '../../../src/acceptance/production/run-production'

const options = {
  diagnosticOnly: false,
  envFile: '/secure/acceptance.env',
  runtime: null,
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
