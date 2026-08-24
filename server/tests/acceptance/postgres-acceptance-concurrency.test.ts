import { afterEach, beforeEach, expect, it } from 'vitest'
import type { AcceptanceRunCreate } from '../../src/acceptance-contract.js'
import { AcceptanceRepository } from '../../src/acceptance-repository.js'
import { openDatabase, type ServerDatabase } from '../../src/db/database.js'
import { createTestDatabase, type TestDatabase } from '../fixtures/postgres.js'

let provisioned: TestDatabase
let database: ServerDatabase

const runInput: AcceptanceRunCreate = {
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
  now: 1,
}

beforeEach(async () => {
  provisioned = await createTestDatabase('acceptance_concurrency')
  database = await openDatabase(provisioned.appUrl)
})

afterEach(async () => {
  await database.close()
  await provisioned.drop()
})

async function terminalRun(repository: AcceptanceRepository) {
  const run = await repository.createRun(runInput)
  await repository.transitionRun(run.id, ['queued'], 'running', 2)
  const acceptanceCase = await repository.createTargetCase({
    runId: run.id,
    targetIndex: 0,
    round: 1,
    scenario: 'kickoff',
    prompt: 'Complete the acceptance action.',
    now: 3,
  })
  await repository.transitionRun(run.id, ['running'], 'cleanup_pending', 4)
  await repository.transitionRun(run.id, ['cleanup_pending'], 'completed', 5)
  return { run, acceptanceCase }
}

it('rejects case creation after the run leaves running state', async () => {
  const repository = new AcceptanceRepository(database.orm)
  const { run } = await terminalRun(repository)

  await expect(
    repository.createTargetCase({
      runId: run.id,
      targetIndex: 0,
      round: 1,
      scenario: 'follow-up-and-tool',
      prompt: 'Late case.',
      now: 6,
    }),
  ).rejects.toThrow('Acceptance run is not running')
})

it('returns a report snapshot that cannot be torn by detail retention', async () => {
  class RetentionRacingRepository extends AcceptanceRepository {
    override async listCases(runId: number) {
      await this.pruneDetailedTerminalRuns(0, 6)
      return super.listCases(runId)
    }
  }
  const repository = new RetentionRacingRepository(database.orm)
  const { run, acceptanceCase } = await terminalRun(repository)

  const snapshot = await repository.getReportSnapshot(run.id)

  expect(snapshot).not.toBeNull()
  expect(snapshot?.run.detailPrunedAt).toBeNull()
  expect(snapshot?.cases.map((item) => item.id)).toEqual([acceptanceCase.id])
})
