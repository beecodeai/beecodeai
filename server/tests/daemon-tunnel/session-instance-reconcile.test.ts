import { asc, eq } from 'drizzle-orm'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { sessions } from '../../src/db/schema.js'
import { type DaemonSeamHarness, startDaemonSeamHarness } from './harness.js'

let harness: DaemonSeamHarness

beforeAll(async () => {
  harness = await startDaemonSeamHarness({ instanceId: 'inst-old' })
  await harness.waitForReachable(20000)
}, 30000)

afterAll(async () => {
  await harness?.stop()
})

describe('Daemon instance change reconciles in-flight Sessions', () => {
  it('fails only in-flight active Sessions when a new instance registers', async () => {
    await harness.target.query(
      `INSERT INTO "sessions" ("id","taskId","agentId","computerId","desiredState","lastStatus","lastStatusAt","createdAt","updatedAt") VALUES
        (101,101,101,$1,'active','preparing',1,1,1),
        (102,102,102,$1,'active','turn_running',1,1,1),
        (103,103,103,$1,'active','idle',1,1,1),
        (104,104,104,$1,'active','turn_error',1,1,1),
        (105,105,105,$1,'active','failed',1,1,1),
        (106,106,106,$1,'active',NULL,NULL,1,1),
        (107,107,107,$1,'ended','turn_running',1,1,1)`,
      [harness.computerId],
    )

    await harness.restartDaemon('inst-new')
    await harness.waitForReachable(20000)

    const statuses = await harness.db.orm
      .select({ id: sessions.id, lastStatus: sessions.lastStatus })
      .from(sessions)
      .orderBy(asc(sessions.id))
    expect(statuses).toEqual([
      { id: 101, lastStatus: 'failed' },
      { id: 102, lastStatus: 'failed' },
      { id: 103, lastStatus: 'idle' },
      { id: 104, lastStatus: 'turn_error' },
      { id: 105, lastStatus: 'failed' },
      { id: 106, lastStatus: null },
      { id: 107, lastStatus: 'turn_running' },
    ])
  })

  it('does not fail Sessions when the same instance reconnects', async () => {
    await harness.target.query(`UPDATE "sessions" SET "lastStatus"='turn_running' WHERE "id"=103`)
    await harness.restartDaemon('inst-new')
    await harness.waitForReachable(20000)
    const [row] = await harness.db.orm
      .select({ id: sessions.id, lastStatus: sessions.lastStatus })
      .from(sessions)
      .where(eq(sessions.id, 103))
    expect(row).toEqual({ id: 103, lastStatus: 'turn_running' })
  })
})
