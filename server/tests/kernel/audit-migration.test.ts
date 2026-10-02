import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { type OpenTestDatabase, openTestDatabase } from '../fixtures/postgres.js'

describe.sequential('auditEvents migration', () => {
  let target: OpenTestDatabase

  beforeEach(async () => {
    target = await openTestDatabase('beecodeai_audit_migration')
  })

  afterEach(async () => target.cleanup())

  it('creates the table with actor/outcome checks and all indexes', async () => {
    const columns = await target.query<{ column_name: string }>(`
      SELECT column_name FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name = 'auditEvents'
      ORDER BY ordinal_position
    `)
    expect(columns.map((row) => row.column_name)).toEqual([
      'id',
      'createdAt',
      'actorType',
      'actorUserId',
      'actorAgentId',
      'actorTaskId',
      'actorName',
      'action',
      'targetType',
      'targetId',
      'targetName',
      'outcome',
      'errorCode',
      'errorMessage',
      'sourceIp',
      'before',
      'after',
      'requestId',
    ])

    const constraints = await target.query<{ conname: string }>(`
      SELECT conname FROM pg_constraint
      WHERE conrelid = 'public."auditEvents"'::regclass AND contype = 'c'
      ORDER BY conname
    `)
    expect(constraints.map((row) => row.conname)).toEqual([
      'auditEvents_actor',
      'auditEvents_outcome',
    ])

    const indexes = await target.query<{ indexname: string }>(`
      SELECT indexname FROM pg_indexes
      WHERE schemaname = 'public' AND tablename = 'auditEvents'
      ORDER BY indexname
    `)
    expect(indexes.map((row) => row.indexname)).toEqual([
      'auditEvents_pkey',
      'idx_auditEvents_action_createdAt_id',
      'idx_auditEvents_actorAgent_createdAt_id',
      'idx_auditEvents_actorUser_createdAt_id',
      'idx_auditEvents_createdAt_id',
      'idx_auditEvents_providerMaterialize_dedupe',
      'idx_auditEvents_requestId',
      'idx_auditEvents_target_createdAt_id',
    ])
  })

  it('rejects invalid actor and outcome rows via check constraints', async () => {
    const insert = (columns: string, values: string) =>
      target.query(`INSERT INTO "auditEvents" (${columns}) VALUES (${values})`)
    await expect(
      insert(
        '"createdAt","actorType","actorUserId","action","targetType","outcome"',
        "1,'anonymous',1,'x','y','success'",
      ),
    ).rejects.toMatchObject({ code: '23514' })
    await expect(
      insert(
        '"createdAt","actorType","action","targetType","outcome"',
        "1,'human','x','y','success'",
      ),
    ).rejects.toMatchObject({ code: '23514' })
    await expect(
      insert(
        '"createdAt","actorType","action","targetType","outcome"',
        "1,'anonymous','x','y','bogus'",
      ),
    ).rejects.toMatchObject({ code: '23514' })
    await insert(
      '"createdAt","actorType","action","targetType","outcome"',
      "1,'anonymous','x','y','success'",
    )
    expect((await target.query(`SELECT 1 FROM "auditEvents"`)).length).toBe(1)
  })

  it('enforces provider materialize dedupe only for successful rows', async () => {
    const insertProvider = (outcome: string) =>
      target.query(
        `INSERT INTO "auditEvents" ("createdAt","actorType","actorUserId","actorAgentId","actorTaskId","action","targetType","targetId","outcome")
         VALUES (1,'agent',1,1,1,'daemon/provider/materialize','modelProvider','1',$1)`,
        [outcome],
      )
    await insertProvider('success')
    await expect(insertProvider('success')).rejects.toMatchObject({ code: '23505' })
    await insertProvider('failure')
    await insertProvider('failure')
    expect((await target.query(`SELECT 1 FROM "auditEvents"`)).length).toBe(3)
  })
})
