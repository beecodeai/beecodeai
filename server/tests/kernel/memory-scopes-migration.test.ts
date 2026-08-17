import Database from 'better-sqlite3'
import { expect, it } from 'vitest'
import { migrateServerDatabase } from '../../src/db/migrations.js'

it('rebuilds legacy Agent Memory into Agent scope without changing IDs or sequence', () => {
  const db = new Database(':memory:')
  db.pragma('foreign_keys = ON')
  db.exec(`
    CREATE TABLE __server_migrations(id TEXT PRIMARY KEY, applied_at INTEGER NOT NULL);
    INSERT INTO __server_migrations VALUES
      ('0000_server_canonical',1),
      ('0001_remove_agent_self_test_locks',1),
      ('0002_attachment_identity',1),
      ('0003_relax_git_repo_url',1);
    CREATE TABLE agents(id INTEGER PRIMARY KEY);
    INSERT INTO agents VALUES(3);
    CREATE TABLE agentMemories(
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      agentId INTEGER NOT NULL REFERENCES agents(id),
      content TEXT NOT NULL,
      maintainedBy TEXT NOT NULL,
      createdTaskId INTEGER,
      lastUsedTaskId INTEGER,
      lastActivatedAt INTEGER NOT NULL,
      createdAt INTEGER NOT NULL,
      updatedAt INTEGER NOT NULL,
      deletedAt INTEGER
    );
    INSERT INTO agentMemories VALUES(7,3,'legacy','agent',11,12,13,14,15,NULL);
  `)

  migrateServerDatabase(db)

  expect(db.prepare('SELECT * FROM memories').get()).toMatchObject({
    id: 7,
    scope: 'agent',
    agentId: 3,
    repoId: null,
    content: 'legacy',
    createdAgentId: null,
    usedTaskCount: 0,
  })
  expect(
    db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='agentMemories'").get(),
  ).toBeUndefined()
  const inserted = db
    .prepare(
      `INSERT INTO memories(scope,agentId,repoId,content,maintainedBy,createdTaskId,createdAgentId,lastUsedTaskId,usedTaskCount,lastActivatedAt,createdAt,updatedAt,deletedAt)
     VALUES('agent',3,NULL,'next','agent',NULL,NULL,NULL,0,1,1,1,NULL)`,
    )
    .run()
  expect(Number(inserted.lastInsertRowid)).toBe(8)
  expect(db.pragma('foreign_keys', { simple: true })).toBe(1)
  db.close()
})
