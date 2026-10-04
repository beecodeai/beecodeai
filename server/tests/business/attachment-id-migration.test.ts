import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { sql } from 'drizzle-orm'
import { drizzle } from 'drizzle-orm/node-postgres'
import { migrate } from 'drizzle-orm/node-postgres/migrator'
import { Client } from 'pg'
import { afterEach, expect, it } from 'vitest'
import { openDatabase } from '../../src/db/database.js'
import {
  applyDdlA,
  readAttachmentIdState,
  runAttachmentIdMigration,
  runAttachmentIdRevert,
} from '../../src/migrate-attachment-ids.js'
import { createTestDatabase, type TestDatabase } from '../fixtures/postgres.js'

const databases: TestDatabase[] = []
const temporaryDirectories: string[] = []
const migrationsDirectory = new URL('../../drizzle/', import.meta.url)

afterEach(async () => {
  for (const directory of temporaryDirectories.splice(0).reverse())
    await rm(directory, { recursive: true, force: true })
  for (const database of databases.splice(0).reverse()) await database.drop()
})

/** 0059 之前的迁移集：模拟部署在跑运维脚本前的库。 */
async function preAttachmentIdMigrationsDirectory(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), 'beecodeai-attachment-id-migrations-'))
  temporaryDirectories.push(directory)
  await mkdir(join(directory, 'meta'))
  for (const filename of await readdir(migrationsDirectory)) {
    if (/^\d{4}_.+\.sql$/.test(filename) && !filename.startsWith('0059_'))
      await writeFile(
        join(directory, filename),
        await readFile(new URL(filename, migrationsDirectory), 'utf8'),
      )
  }
  const journal = JSON.parse(
    await readFile(new URL('meta/_journal.json', migrationsDirectory), 'utf8'),
  ) as { entries: Array<{ idx: number }> }
  journal.entries = journal.entries.filter((entry) => entry.idx <= 58)
  await writeFile(join(directory, 'meta', '_journal.json'), JSON.stringify(journal, null, 2) + '\n')
  return directory
}

const OLD_A = '0198a123-4567-7890-abcd-ef0123456789'
const OLD_B = '0198a123-4567-7890-abcd-ef0123456790'
const MISSING = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee'

it('migrates attachment ids and refs, then reverts from the mapping', async () => {
  const target = await createTestDatabase('beecodeai_attachment_id_migration')
  databases.push(target)
  const baseline = new Client({ connectionString: target.appUrl })
  await baseline.connect()
  try {
    await migrate(drizzle(baseline), {
      migrationsFolder: await preAttachmentIdMigrationsDirectory(),
      migrationsSchema: 'public',
      migrationsTable: '__drizzle_migrations',
    })
    await baseline.query(
      'INSERT INTO "attachments" ("id","taskId","createdByUserId","filename","extension","sizeBytes","createdAt") VALUES ($1,1,NULL,$2,$3,$4,$5),($6,1,NULL,$7,$8,$9,$10)',
      [
        OLD_A,
        'a.png',
        'png',
        3,
        Date.UTC(2026, 0, 1),
        OLD_B,
        'b.txt',
        'txt',
        2,
        Date.UTC(2026, 0, 1),
      ],
    )
    await baseline.query(
      'INSERT INTO "tasks" ("repoId","title","description","status","createdAt","updatedAt") VALUES (1,$1,$2,$3,1,1)',
      ['Migrated', '![a](mention://attachment/20250101/' + OLD_A + '.bin)', 'open'],
    )
    await baseline.query(
      'INSERT INTO "taskEvents" ("taskId","type","authorType","createdAt","content") VALUES (1,$1,$2,1,$3)',
      [
        'comment',
        'human',
        '[b](mention://attachment/20260101/' +
          OLD_B +
          '.txt) [dangling](mention://attachment/20260101/' +
          MISSING +
          '.png)',
      ],
    )
  } finally {
    await baseline.end()
  }

  const attachmentDir = await mkdtemp(join(tmpdir(), 'beecodeai-attachment-id-bytes-'))
  temporaryDirectories.push(attachmentDir)
  await mkdir(join(attachmentDir, '20260101'), { recursive: true })
  await writeFile(join(attachmentDir, '20260101', OLD_A + '.png'), 'png')
  await writeFile(join(attachmentDir, '20260101', OLD_B + '.txt'), 'txt')

  const mappingPath = join(attachmentDir, 'attachment-id-mapping.json')
  const database = await openDatabase(target.appUrl, { migrate: false })
  try {
    expect(await readAttachmentIdState(database.orm)).toBe('text')

    const dryRun: string[] = []
    await runAttachmentIdMigration({
      orm: database.orm,
      attachmentDir,
      mappingPath,
      apply: false,
      write: (value) => dryRun.push(value),
    })
    expect(dryRun.join('\n')).toContain('state=text')
    expect(dryRun.join('\n')).toContain('resolvableRefs=2 danglingOldRefs=1')
    expect(await readAttachmentIdState(database.orm)).toBe('text')

    await runAttachmentIdMigration({
      orm: database.orm,
      attachmentDir,
      mappingPath,
      apply: true,
      write: () => undefined,
    })
    expect(await readAttachmentIdState(database.orm)).toBe('terminal')

    const attachments = await database.orm.execute<{ id: number; extension: string }>(
      sql.raw('SELECT "id","extension" FROM "attachments" ORDER BY "id"'),
    )
    expect(attachments.rows).toEqual([
      { id: 1, extension: 'png' },
      { id: 2, extension: 'txt' },
    ])
    expect(await readdir(join(attachmentDir, '20260101'))).toEqual(['1.png', '2.txt'])
    const task = await database.orm.execute<{ description: string }>(
      sql.raw('SELECT "description" FROM "tasks" WHERE "id"=1'),
    )
    expect(task.rows[0]?.description).toBe('![a](mention://attachment/1.png)')
    const event = await database.orm.execute<{ content: string }>(
      sql.raw('SELECT "content" FROM "taskEvents" WHERE "id"=1'),
    )
    expect(event.rows[0]?.content).toBe(
      '[b](mention://attachment/2.txt) [dangling](mention://attachment/20260101/' +
        MISSING +
        '.png)',
    )
    const outbox = await database.orm.execute<{ kind: string; sourceId: number }>(
      sql.raw('SELECT "kind","sourceId" FROM "searchOutbox" ORDER BY "kind"'),
    )
    expect(outbox.rows).toEqual([
      { kind: 'event', sourceId: 1 },
      { kind: 'task', sourceId: 1 },
    ])

    await runAttachmentIdRevert({ orm: database.orm, mappingPath, write: () => undefined })
    expect(await readAttachmentIdState(database.orm)).toBe('text')
    expect(await readdir(join(attachmentDir, '20260101'))).toEqual([OLD_A + '.png', OLD_B + '.txt'])
    const revertedTask = await database.orm.execute<{ description: string }>(
      sql.raw('SELECT "description" FROM "tasks" WHERE "id"=1'),
    )
    expect(revertedTask.rows[0]?.description).toBe(
      '![a](mention://attachment/20260101/' + OLD_A + '.png)',
    )
  } finally {
    await database.close()
  }
})

it('resumes a half-applied migration and is idempotent once terminal', async () => {
  const target = await createTestDatabase('beecodeai_attachment_id_resume')
  databases.push(target)
  const baseline = new Client({ connectionString: target.appUrl })
  await baseline.connect()
  try {
    await migrate(drizzle(baseline), {
      migrationsFolder: await preAttachmentIdMigrationsDirectory(),
      migrationsSchema: 'public',
      migrationsTable: '__drizzle_migrations',
    })
    await baseline.query(
      'INSERT INTO "attachments" ("id","taskId","createdByUserId","filename","extension","sizeBytes","createdAt") VALUES ($1,NULL,NULL,$2,$3,$4,$5)',
      [OLD_A, 'a.png', 'png', 3, Date.UTC(2026, 0, 1)],
    )
    await baseline.query(
      'INSERT INTO "taskEvents" ("taskId","type","authorType","createdAt","content") VALUES (1,$1,$2,1,$3)',
      ['comment', 'human', '![a](mention://attachment/20260101/' + OLD_A + '.png)'],
    )
  } finally {
    await baseline.end()
  }

  const attachmentDir = await mkdtemp(join(tmpdir(), 'beecodeai-attachment-id-resume-'))
  temporaryDirectories.push(attachmentDir)
  await mkdir(join(attachmentDir, '20260101'), { recursive: true })
  await writeFile(join(attachmentDir, '20260101', OLD_A + '.png'), 'png')

  const mappingPath = join(attachmentDir, 'mapping.json')
  const database = await openDatabase(target.appUrl, { migrate: false })
  try {
    // 模拟 DDL-A 已执行但数据/DDL-B 未跑（legacyId 仍在）。
    await applyDdlA(database.orm)
    expect(await readAttachmentIdState(database.orm)).toBe('half-applied')

    await runAttachmentIdMigration({
      orm: database.orm,
      attachmentDir,
      mappingPath,
      apply: true,
      write: () => undefined,
    })
    expect(await readAttachmentIdState(database.orm)).toBe('terminal')
    expect(await readdir(join(attachmentDir, '20260101'))).toEqual(['1.png'])
    const event = await database.orm.execute<{ content: string }>(
      sql.raw('SELECT "content" FROM "taskEvents" WHERE "id"=1'),
    )
    expect(event.rows[0]?.content).toBe('![a](mention://attachment/1.png)')

    // 终态重复 --apply：no-op。
    const repeated: string[] = []
    await runAttachmentIdMigration({
      orm: database.orm,
      attachmentDir,
      mappingPath,
      apply: true,
      write: (value) => repeated.push(value),
    })
    expect(repeated.join('\n')).toContain('无需迁移')
  } finally {
    await database.close()
  }
})
