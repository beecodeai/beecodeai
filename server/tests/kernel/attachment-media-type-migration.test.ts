import { copyFile, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { drizzle } from 'drizzle-orm/node-postgres'
import { migrate } from 'drizzle-orm/node-postgres/migrator'
import { Client } from 'pg'
import { afterEach, expect, it } from 'vitest'
import { openDatabase } from '../../src/db/database.js'
import { runAttachmentIdMigration } from '../../src/migrate-attachment-ids.js'
import { createTestDatabase, type TestDatabase } from '../fixtures/postgres.js'

const databases: TestDatabase[] = []
const temporaryDirectories: string[] = []
const migrationsDirectory = new URL('../../drizzle/', import.meta.url)

afterEach(async () => {
  for (const directory of temporaryDirectories.splice(0).reverse()) {
    await rm(directory, { recursive: true, force: true })
  }
  for (const database of databases.splice(0).reverse()) await database.drop()
})

async function preDropMigrationsDirectory(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), 'beecodeai-attachment-migrations-'))
  temporaryDirectories.push(directory)
  await mkdir(join(directory, 'meta'))
  for (const filename of await readdir(migrationsDirectory)) {
    if (/^\d{4}_.+\.sql$/.test(filename) && filename !== '0023_drop_attachment_media_type.sql') {
      await copyFile(new URL(filename, migrationsDirectory), join(directory, filename))
    }
  }
  const journal = JSON.parse(
    await readFile(new URL('meta/_journal.json', migrationsDirectory), 'utf8'),
  ) as { entries: Array<{ idx: number }> }
  journal.entries = journal.entries.filter((entry) => entry.idx <= 22)
  await writeFile(join(directory, 'meta', '_journal.json'), `${JSON.stringify(journal, null, 2)}\n`)
  return directory
}

it('drops only the derived attachment MIME column when upgrading an existing database', async () => {
  const target = await createTestDatabase('beecodeai_attachment_mime_upgrade')
  databases.push(target)
  const baseline = new Client({ connectionString: target.appUrl })
  await baseline.connect()
  try {
    await migrate(drizzle(baseline), {
      migrationsFolder: await preDropMigrationsDirectory(),
      migrationsSchema: 'public',
      migrationsTable: '__drizzle_migrations',
    })
    await baseline.query(`
      INSERT INTO "attachments" ("id","taskId","filename","extension","mediaType","sizeBytes","createdAt")
      VALUES ('0198a123-4567-7890-abcd-ef0123456789',NULL,'data.tsv','tsv','application/octet-stream',12,1)
    `)
  } finally {
    await baseline.end()
  }

  // 存量文本 id 必须由运维脚本先迁移；服务端启动的 0059 条件迁移只服务空库。
  const attachmentDir = await mkdtemp(join(tmpdir(), 'beecodeai-attachment-ids-'))
  temporaryDirectories.push(attachmentDir)
  await mkdir(join(attachmentDir, '19700101'), { recursive: true })
  await writeFile(
    join(attachmentDir, '19700101', '0198a123-4567-7890-abcd-ef0123456789.tsv'),
    'fixture',
  )
  const migration = await openDatabase(target.appUrl, { migrate: false })
  try {
    await runAttachmentIdMigration({
      orm: migration.orm,
      attachmentDir,
      mappingPath: join(attachmentDir, 'mapping.json'),
      apply: true,
    })
  } finally {
    await migration.close()
  }

  const upgraded = await openDatabase(target.appUrl)
  const client = new Client({ connectionString: target.appUrl })
  await client.connect()
  try {
    const columns = await client.query<{ column_name: string }>(`
      SELECT column_name
      FROM information_schema.columns
      WHERE table_schema='public' AND table_name='attachments'
      ORDER BY column_name
    `)
    expect(columns.rows.map((row) => row.column_name)).not.toContain('mediaType')
    const rows = await client.query(`
      SELECT "id","filename","extension","sizeBytes","createdAt"
      FROM "attachments"
    `)
    expect(rows.rows).toEqual([
      {
        id: 1,
        filename: 'data.tsv',
        extension: 'tsv',
        sizeBytes: '12',
        createdAt: '1',
      },
    ])
  } finally {
    await client.end()
    await upgraded.close()
  }
})
