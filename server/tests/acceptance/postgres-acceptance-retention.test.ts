import { sql } from 'drizzle-orm'
import { afterEach, beforeEach, expect, it } from 'vitest'
import type { AcceptanceRunCreate } from '../../src/acceptance-contract.js'
import { AcceptanceRepository } from '../../src/acceptance-repository.js'
import { openDatabase, type ServerDatabase } from '../../src/db/database.js'
import { acceptanceRuns } from '../../src/db/schema.js'
import { createTestDatabase, type TestDatabase } from '../fixtures/postgres.js'

let provisioned: TestDatabase
let db: ServerDatabase

function runInput(now: number): AcceptanceRunCreate {
  return {
    profile: 'quick',
    rounds: 1,
    targets: [
      {
        computerId: 1,
        runtimeType: 'claude',
        model: { kind: 'builtin', modelId: 'sonnet' },
      },
    ],
    environment: {
      serverBuildId: 'server-build',
      computers: [
        {
          computerId: 1,
          instanceId: 'daemon-instance',
          buildId: 'daemon-build',
          platform: 'linux',
          arch: 'x64',
          runtimes: [{ runtimeType: 'claude', version: '1.0.0' }],
        },
      ],
    },
    now,
  }
}

beforeEach(async () => {
  provisioned = await createTestDatabase('acceptance_retention')
  db = await openDatabase(provisioned.appUrl)
})

afterEach(async () => {
  await db.close()
  await provisioned.drop()
})

it('retains twenty detailed terminal runs and prunes only older case detail', async () => {
  const repository = new AcceptanceRepository(db.orm)
  for (let index = 0; index < 22; index += 1) {
    const run = await repository.createRun(runInput(100 + index))
    await repository.transitionRun(run.id, ['queued'], 'running', 200 + index)
    await repository.createTargetCase({
      runId: run.id,
      targetIndex: 0,
      round: 1,
      scenario: 'kickoff',
      prompt: `prompt-${index}`,
      now: 300 + index,
    })
    await repository.transitionRun(run.id, ['running'], 'cancelling', 350 + index)
    await repository.failUnfinishedCases(run.id, { code: 'RunCancelled' }, 400 + index)
    await repository.transitionRun(run.id, ['cancelling'], 'cleanup_pending', 500 + index)
    await repository.transitionRun(run.id, ['cleanup_pending'], 'failed', 600 + index, {
      code: 'RunCancelled',
      message: 'cancelled',
    })
  }
  const pending = await repository.createRun(runInput(1_000))
  await repository.transitionRun(pending.id, ['queued'], 'cancelling', 1_001)
  await repository.transitionRun(pending.id, ['cancelling'], 'cleanup_pending', 1_002)

  const pruned = await repository.pruneDetailedTerminalRuns(20)

  expect(pruned).toHaveLength(2)
  expect(await db.orm.select().from(acceptanceRuns)).toHaveLength(23)
  const caseCounts = await db.orm.execute<{ runId: number; count: number }>(sql`
    SELECT "runId", count(*)::int AS count
    FROM "acceptanceCases"
    GROUP BY "runId"
    ORDER BY "runId"
  `)
  expect(caseCounts.rows).toHaveLength(20)
  expect(pruned.map((row) => row.id)).not.toContain(pending.id)
})
