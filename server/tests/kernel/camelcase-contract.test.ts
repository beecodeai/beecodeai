import { readFileSync } from 'node:fs'
import { expect, it } from 'vitest'
import { DAEMON_EXECUTION_METHODS, SERVER_METHODS } from '../../src/methods.js'

const camelSegment = /^[a-z][A-Za-z0-9]*$/

it('publishes only camelCase HTTP module and action segments', () => {
  for (const method of [...SERVER_METHODS, ...DAEMON_EXECUTION_METHODS]) {
    for (const segment of method.split('/')) expect(segment, method).toMatch(camelSegment)
  }
})

it('keeps canonical retained method spellings', () => {
  expect(SERVER_METHODS).toContain('modelProvider/list')
  expect(SERVER_METHODS).toContain('daemon/computer/heartbeat')
  expect(SERVER_METHODS).not.toContain('daemon/computer/reportStatus')
  expect(SERVER_METHODS).toContain('daemon/session/taskEventsCatchUp')
  expect(DAEMON_EXECUTION_METHODS).toContain('session/messagesStream')
  expect(DAEMON_EXECUTION_METHODS).toContain('runtime/runtimeInfo')
})

it('defines fresh Server SQL with camelCase owned identifiers', () => {
  const sql = readFileSync(
    new URL('../../drizzle/0000_canonical-postgresql.sql', import.meta.url),
    'utf8',
  )
  expect(sql).toContain('CREATE TABLE "modelProviders"')
  expect(sql).toContain('"name" text NOT NULL')
  expect(sql).toContain('CREATE TABLE "taskEvents"')
  expect(sql).toContain('CREATE TABLE "pullRequests"')
  expect(sql).not.toMatch(
    /\b(?:model_providers|task_events|pull_requests|display_name|created_at)\b/,
  )
})
