import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { AuditRetention } from '../../src/audit-retention.js'
import { type OpenTestDatabase, openTestDatabase } from '../fixtures/postgres.js'

const DAY = 24 * 60 * 60 * 1000
const NOW = 1_800_000_000_000

describe.sequential('audit retention', () => {
  let target: OpenTestDatabase

  beforeEach(async () => {
    target = await openTestDatabase('beecodeai_audit_retention')
  })

  afterEach(async () => target.cleanup())

  async function insertAt(createdAt: number, label: string): Promise<void> {
    await target.query(
      `INSERT INTO "auditEvents" ("createdAt","actorType","action","targetType","outcome")
       VALUES ($1,'anonymous',$2,'test','success')`,
      [createdAt, label],
    )
  }

  async function labels(): Promise<string[]> {
    const rows = await target.query<{ action: string }>(
      `SELECT action FROM "auditEvents" ORDER BY "createdAt", "id"`,
    )
    return rows.map((row) => row.action)
  }

  it('deletes only records older than 365 days and keeps the exact boundary', async () => {
    await insertAt(NOW, 'now')
    await insertAt(NOW - 100 * DAY, 'fresh')
    await insertAt(NOW - 364 * DAY, 'almost')
    await insertAt(NOW - 365 * DAY, 'boundary')
    await insertAt(NOW - 365 * DAY - 1, 'expired-one-ms')
    await insertAt(NOW - 400 * DAY, 'expired')
    const retention = new AuditRetention(target.database.orm, { now: () => NOW })
    expect(await retention.tick()).toBe(2)
    expect(await labels()).toEqual(['boundary', 'almost', 'fresh', 'now'])
  })

  it('loops batches until empty within one tick', async () => {
    for (let index = 0; index < 5; index += 1) await insertAt(NOW - 400 * DAY, `old-${index}`)
    const retention = new AuditRetention(target.database.orm, { now: () => NOW, batchSize: 2 })
    expect(await retention.tick()).toBe(5)
    expect(await labels()).toEqual([])
  })

  it('stops at the per-tick batch cap', async () => {
    for (let index = 0; index < 5; index += 1) await insertAt(NOW - 400 * DAY, `old-${index}`)
    const retention = new AuditRetention(target.database.orm, {
      now: () => NOW,
      batchSize: 2,
      maxBatchesPerTick: 1,
    })
    expect(await retention.tick()).toBe(2)
    expect((await labels()).length).toBe(3)
  })

  it('is reentrancy-safe and start/stop is idempotent', async () => {
    const retention = new AuditRetention(target.database.orm, {
      now: () => NOW,
      intervalMs: 60_000,
    })
    retention.start()
    retention.start()
    await retention.stop()
    await retention.stop()
  })
})
