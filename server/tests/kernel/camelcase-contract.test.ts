import { readFileSync } from 'node:fs'
import { expect, it } from 'vitest'
import { DAEMON_EXECUTION_METHODS, SERVER_METHODS } from '../../src/methods.js'

const camelSegment = /^[a-z][A-Za-z0-9]*$/

it('publishes only camelCase HTTP module and action segments', () => {
  const externalMethods = new Set(['runtime/agent-self-test', 'runtime/provider-self-test'])
  for (const method of [...SERVER_METHODS, ...DAEMON_EXECUTION_METHODS]) {
    if (externalMethods.has(method)) continue
    for (const segment of method.split('/')) expect(segment, method).toMatch(camelSegment)
  }
})

it('keeps canonical retained method spellings', () => {
  expect(SERVER_METHODS).toContain('modelProvider/list')
  expect(SERVER_METHODS).toContain('daemon/session/statusChanged')
  expect(SERVER_METHODS).toContain('daemon/session/taskEventsCatchUp')
  expect(DAEMON_EXECUTION_METHODS).toContain('session/messagesStream')
  expect(DAEMON_EXECUTION_METHODS).toContain('runtime/runtimeInfo')
})

it('defines fresh Server SQL with camelCase owned identifiers', () => {
  const sql = readFileSync(
    new URL('../../drizzle/0000_server_canonical.sql', import.meta.url),
    'utf8',
  )
  expect(sql).toContain('CREATE TABLE modelProviders')
  expect(sql).toContain('displayName TEXT NOT NULL')
  expect(sql).toContain('CREATE TABLE taskEvents')
  expect(sql).toContain('CREATE TABLE pullRequests')
  expect(sql).not.toMatch(
    /\b(?:model_providers|task_events|pull_requests|display_name|created_at)\b/,
  )
})
