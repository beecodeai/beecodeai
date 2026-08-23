import { afterEach, beforeEach, expect, it } from 'vitest'
import { type OpenTestDatabase, openTestDatabase } from '../fixtures/postgres.js'

let target: OpenTestDatabase

beforeEach(async () => {
  target = await openTestDatabase('acceptance_schema')
})

afterEach(async () => {
  await target.cleanup()
})

it('creates the acceptance tables and immutable Agent ownership column without foreign keys', async () => {
  const columns = await target.query<{ tableName: string; columnName: string }>(`
    SELECT table_name AS "tableName", column_name AS "columnName"
    FROM information_schema.columns
    WHERE table_schema = 'public'
      AND table_name IN ('acceptanceRuns', 'acceptanceCases', 'agents')
    ORDER BY table_name, ordinal_position
  `)
  const names = new Set(columns.map((row) => `${row.tableName}.${row.columnName}`))
  for (const name of [
    'acceptanceRuns.targets',
    'acceptanceRuns.environment',
    'acceptanceRuns.ownedResources',
    'acceptanceRuns.summary',
    'acceptanceRuns.cleanup',
    'acceptanceCases.scope',
    'acceptanceCases.representativeTargetIndex',
    'acceptanceCases.evidence',
    'agents.acceptanceRunId',
  ])
    expect(names).toContain(name)

  const constraints = await target.query<{ type: string }>(`
    SELECT contype AS type
    FROM pg_constraint
    WHERE conrelid IN ('"acceptanceRuns"'::regclass, '"acceptanceCases"'::regclass)
      AND contype IN ('c', 'f')
  `)
  expect(constraints).toEqual([])
})

it('installs only the required active, history, stable-case and ownership indexes', async () => {
  const indexes = await target.query<{ name: string; definition: string }>(`
    SELECT indexname AS name, indexdef AS definition
    FROM pg_indexes
    WHERE schemaname = 'public'
      AND (indexname LIKE 'idx_acceptance%' OR indexname = 'idx_agents_acceptanceRunId')
    ORDER BY indexname
  `)
  expect(indexes.map((row) => row.name)).toEqual([
    'idx_acceptanceCases_computer_key',
    'idx_acceptanceCases_runId_id',
    'idx_acceptanceCases_target_key',
    'idx_acceptanceRuns_history',
    'idx_acceptanceRuns_single_active',
    'idx_agents_acceptanceRunId',
  ])
  expect(
    indexes.find((row) => row.name === 'idx_acceptanceRuns_single_active')?.definition,
  ).toContain(
    "WHERE (status = ANY (ARRAY['queued'::text, 'running'::text, 'cancelling'::text, 'cleanup_pending'::text]))",
  )
  expect(
    indexes.find((row) => row.name === 'idx_acceptanceCases_target_key')?.definition,
  ).toContain("WHERE (scope = 'target'::text)")
  expect(
    indexes.find((row) => row.name === 'idx_acceptanceCases_computer_key')?.definition,
  ).toContain("WHERE (scope = 'computer'::text)")
})
