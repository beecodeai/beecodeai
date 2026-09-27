import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import {
  planAttachmentCreatedByBackfill,
  runAttachmentCreatedByBackfill,
} from '../../src/backfill-attachment-created-by.js'
import { openDatabase, type ServerDatabase } from '../../src/db/database.js'
import { attachments, tasks, users } from '../../src/db/schema.js'
import { createTestDatabase, type TestDatabase } from '../fixtures/postgres.js'

describe('backfill-attachment-created-by plan（纯函数）', () => {
  it('已挂任务按任务创建者/负责人回填，孤儿与无法确定的行进清单', () => {
    const plan = planAttachmentCreatedByBackfill([
      { id: 'a1', taskId: 1, taskOwnerUserId: 2 },
      { id: 'a2', taskId: 2, taskOwnerUserId: 3 },
      { id: 'a3', taskId: 3, taskOwnerUserId: null },
      { id: 'a4', taskId: null, taskOwnerUserId: null },
      { id: 'a5', taskId: 999, taskOwnerUserId: null },
    ])
    expect(plan.changes).toEqual([
      { attachmentId: 'a1', taskId: 1, toUserId: 2 },
      { attachmentId: 'a2', taskId: 2, toUserId: 3 },
    ])
    expect(plan.orphanIds).toEqual(['a4'])
    expect(plan.unresolvedIds).toEqual(['a3', 'a5'])
    expect(plan.summary).toEqual({ pending: 5, backfillable: 2, orphans: 1, unresolved: 2 })
  })
})

describe('backfill-attachment-created-by DB（dry-run / apply / 幂等）', () => {
  let target: TestDatabase
  let database: ServerDatabase

  beforeAll(async () => {
    target = await createTestDatabase('beecodeai_t43681_backfill')
    database = await openDatabase(target.appUrl)
    const orm = database.orm
    await orm.insert(users).values([
      {
        id: 1,
        email: 'admin@example.test',
        displayName: 'Admin',
        status: 'active',
        isSuperAdmin: true,
        passwordHash: 'x',
        createdAt: 1,
        updatedAt: 1,
      },
      {
        id: 2,
        email: 'u2@example.test',
        displayName: 'User 2',
        status: 'active',
        isSuperAdmin: false,
        passwordHash: 'x',
        createdAt: 1,
        updatedAt: 1,
      },
      {
        id: 3,
        email: 'u3@example.test',
        displayName: 'User 3',
        status: 'active',
        isSuperAdmin: false,
        passwordHash: 'x',
        createdAt: 1,
        updatedAt: 1,
      },
    ])
    await orm.insert(tasks).values([
      {
        id: 1,
        repoId: 1,
        title: 'T1',
        status: 'open',
        createdByUserId: 2,
        ownerUserId: 3,
        createdAt: 1,
        updatedAt: 1,
      },
      {
        id: 2,
        repoId: 1,
        title: 'T2',
        status: 'open',
        createdByUserId: null,
        ownerUserId: 3,
        createdAt: 1,
        updatedAt: 1,
      },
      {
        id: 3,
        repoId: 1,
        title: 'T3',
        status: 'open',
        createdByUserId: null,
        ownerUserId: null,
        createdAt: 1,
        updatedAt: 1,
      },
    ])
    await orm.insert(attachments).values([
      {
        id: 'a1',
        taskId: 1,
        createdByUserId: null,
        filename: 'a1.png',
        extension: 'png',
        sizeBytes: 1,
        createdAt: 1,
      },
      {
        id: 'a2',
        taskId: 2,
        createdByUserId: null,
        filename: 'a2.png',
        extension: 'png',
        sizeBytes: 1,
        createdAt: 1,
      },
      {
        id: 'a3',
        taskId: 3,
        createdByUserId: null,
        filename: 'a3.png',
        extension: 'png',
        sizeBytes: 1,
        createdAt: 1,
      },
      {
        id: 'a4',
        taskId: null,
        createdByUserId: null,
        filename: 'a4.png',
        extension: 'png',
        sizeBytes: 1,
        createdAt: 1,
      },
      {
        id: 'a5',
        taskId: 999,
        createdByUserId: null,
        filename: 'a5.png',
        extension: 'png',
        sizeBytes: 1,
        createdAt: 1,
      },
    ])
  })

  afterAll(async () => {
    await database.close()
    await target.drop()
  })

  function rows() {
    return database.orm
      .select({ id: attachments.id, createdByUserId: attachments.createdByUserId })
      .from(attachments)
      .orderBy(attachments.id)
  }

  it('dry-run 不写、apply 写对、再跑幂等，孤儿保持 NULL', async () => {
    const dry = await runAttachmentCreatedByBackfill({
      orm: database.orm,
      apply: false,
      write: () => {},
    })
    expect(dry.summary).toEqual({ pending: 5, backfillable: 2, orphans: 1, unresolved: 2 })
    expect((await rows()).map((row) => [row.id, row.createdByUserId])).toEqual([
      ['a1', null],
      ['a2', null],
      ['a3', null],
      ['a4', null],
      ['a5', null],
    ])

    const applied = await runAttachmentCreatedByBackfill({
      orm: database.orm,
      apply: true,
      write: () => {},
    })
    expect(applied.summary.backfillable).toBe(2)
    expect((await rows()).map((row) => [row.id, row.createdByUserId])).toEqual([
      ['a1', 2],
      ['a2', 3],
      ['a3', null],
      ['a4', null],
      ['a5', null],
    ])

    const again = await runAttachmentCreatedByBackfill({
      orm: database.orm,
      apply: true,
      write: () => {},
    })
    expect(again.summary).toEqual({ pending: 3, backfillable: 0, orphans: 1, unresolved: 2 })
  })
})
