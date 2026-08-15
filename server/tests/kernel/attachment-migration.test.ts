import Database from 'better-sqlite3'
import { afterEach, expect, it } from 'vitest'
import { migrateServerDatabase } from '../../src/db/migrations.js'

let sqlite: Database.Database | undefined
afterEach(() => sqlite?.close())

it('migrates legacy Attachment identity while preserving the canonical file location', () => {
  sqlite = new Database(':memory:')
  sqlite.exec(`
    CREATE TABLE __server_migrations(id TEXT PRIMARY KEY, applied_at INTEGER NOT NULL);
    INSERT INTO __server_migrations VALUES('0000_server_canonical',1);
    CREATE TABLE attachments(
      id TEXT PRIMARY KEY, taskId TEXT NOT NULL, ownerKind TEXT NOT NULL, ownerId TEXT NOT NULL,
      filename TEXT NOT NULL, mediaType TEXT NOT NULL, sizeBytes INTEGER NOT NULL,
      contentRef TEXT NOT NULL UNIQUE, status TEXT NOT NULL, createdAt INTEGER NOT NULL,
      updatedAt INTEGER NOT NULL
    );
    INSERT INTO attachments VALUES(
      'attachment_old','task-1','task','task-1','report.pdf','application/pdf',3,
      '20260815/0198a123-4567-7890-abcd-ef0123456789.pdf','ready',123,124
    );
  `)

  migrateServerDatabase(sqlite)

  expect(sqlite.prepare('SELECT * FROM attachments').get()).toEqual({
    id: '0198a123-4567-7890-abcd-ef0123456789',
    taskId: 'task-1',
    filename: 'report.pdf',
    extension: 'pdf',
    mediaType: 'application/pdf',
    sizeBytes: 3,
    createdAt: 123,
  })
})
