import { eq } from 'drizzle-orm'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import {
  recordEngineStates,
  recordModelTestStatus,
  toEngineStates,
} from '../../src/computer-observations.js'
import type { ServerDatabase } from '../../src/db/database.js'
import { computers } from '../../src/db/schema.js'
import { type OpenTestDatabase, openTestDatabase } from '../fixtures/postgres.js'

let target: OpenTestDatabase
beforeEach(async () => {
  target = await openTestDatabase('computer_observations')
  await target.client.query(`
    INSERT INTO "users" ("id","account","displayName","status","passwordHash","isSuperAdmin","createdAt","updatedAt")
    VALUES (1,'obs@test','Obs','active','x',true,1,1);
    INSERT INTO "computers" ("id","ownerUserId","name","createdAt","updatedAt")
    VALUES (1, 1, 'C', 1, 1);
  `)
})
afterEach(async () => {
  await target.cleanup()
})

it('projects manage items into the three engine states', () => {
  expect(
    toEngineStates([
      { type: 'claude', availability: 'available' },
      { type: 'codex', availability: 'unavailable' },
      { type: 'deepseekharness', availability: 'unavailable', error: 'install failed' },
    ]),
  ).toEqual({
    claude: 'available',
    codex: 'unavailable',
    deepseekharness: 'failed',
  })
})

it('stores the last engine snapshot and model test status on the computer row', async () => {
  await recordEngineStates(target.database, 1, { claude: 'available', codex: 'failed' })
  await recordModelTestStatus(target.database, 1, 'failed')

  const [row] = await target.database.orm
    .select({
      lastEngineStatesJson: computers.lastEngineStatesJson,
      lastModelTestStatus: computers.lastModelTestStatus,
    })
    .from(computers)
    .where(eq(computers.id, 1))
  expect(row).toEqual({
    lastEngineStatesJson: { claude: 'available', codex: 'failed' },
    lastModelTestStatus: 'failed',
  })
})

it('is best-effort: a failed write only logs, it never rejects the RPC', async () => {
  const error = vi.spyOn(console, 'error').mockImplementation(() => undefined)
  const broken = {
    orm: {
      update() {
        throw new Error('db down')
      },
    },
  } as unknown as ServerDatabase

  await expect(recordEngineStates(broken, 1, { claude: 'available' })).resolves.toBeUndefined()
  await expect(recordModelTestStatus(broken, 1, 'success')).resolves.toBeUndefined()
  expect(error).toHaveBeenCalledTimes(2)
  error.mockRestore()
})
