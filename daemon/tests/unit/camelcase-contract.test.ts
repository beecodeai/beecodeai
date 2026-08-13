import { readFileSync } from 'node:fs'
import { expect, it } from 'vitest'
import { Methods } from '../../src/wire/methods'

it('publishes only camelCase retained Daemon method segments', () => {
  const externalMethods = new Set([Methods.runtime.providerSelfTest, Methods.runtime.agentSelfTest])
  for (const group of Object.values(Methods)) {
    for (const method of Object.values(group)) {
      if (externalMethods.has(method)) continue
      for (const segment of method.split('/'))
        expect(segment, method).toMatch(/^[a-z][A-Za-z0-9]*$/)
    }
  }
})

it('uses camelCase fresh checkpoint and Message Store identifiers', () => {
  const checkpoint = readFileSync(
    new URL('../../drizzle/0000_light_terrax.sql', import.meta.url),
    'utf8',
  )
  const messageStore = readFileSync(
    new URL('../../src/session/message-store/schema.ts', import.meta.url),
    'utf8',
  )
  expect(checkpoint).toContain('sessionCheckpoints')
  expect(checkpoint).toContain('lastConsumedEventId')
  expect(messageStore).toContain('createdAt')
  expect(messageStore).toContain('contentType')
  expect(checkpoint).not.toMatch(/\b(?:session_checkpoints|session_id|last_consumed_event_id)\b/)
})
