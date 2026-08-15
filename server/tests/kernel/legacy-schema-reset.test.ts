import { execFileSync } from 'node:child_process'
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import Database from 'better-sqlite3'
import { afterEach, describe, expect, it } from 'vitest'
import { migrateServerDatabase } from '../../src/db/migrations.js'
import { inspectCanonicalSchema } from '../../src/db/schema-introspection.js'

const cleanup: string[] = []
afterEach(() => {
  for (const path of cleanup.splice(0)) rmSync(path, { recursive: true, force: true })
})
function createLegacyDatabase(): Database.Database {
  const root = mkdtempSync(join(tmpdir(), 'legacy-daemon-schema-'))
  cleanup.push(root)
  execFileSync('git', ['archive', 'a2f10d91469d6429055cbb1d14940a6a3f36abd5', 'server/drizzle'], {
    cwd: new URL('../../../', import.meta.url),
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  const archive = execFileSync(
    'git',
    ['archive', 'a2f10d91469d6429055cbb1d14940a6a3f36abd5', 'server/drizzle'],
    { cwd: new URL('../../../', import.meta.url) },
  )
  execFileSync('tar', ['-x', '-C', root], { input: archive })
  const db = new Database(join(root, 'legacy.db'))
  const dir = join(root, 'server/drizzle')
  for (const file of readdirSync(dir)
    .filter((name) => /^\d+.*\.sql$/.test(name))
    .sort()) {
    const sql = readFileSync(join(dir, file), 'utf8')
    for (const statement of sql
      .split('--> statement-breakpoint')
      .map((part) => part.trim())
      .filter(Boolean))
      db.exec(statement)
  }
  db.pragma('foreign_keys = ON')
  return db
}

describe('copied daemon schema reset', () => {
  it('resets the real frozen empty daemon schema to the canonical server schema', () => {
    const db = createLegacyDatabase()
    expect(inspectCanonicalSchema(db).tables).toContain('stages')
    migrateServerDatabase(db)
    expect(inspectCanonicalSchema(db).tables).toEqual([
      '__server_migrations',
      'agentMemories',
      'agents',
      'attachments',
      'collections',
      'computers',
      'credentialFiles',
      'credentials',
      'modelProviders',
      'pullRequests',
      'repos',
      'sessions',
      'taskEvents',
      'tasks',
    ])
    db.close()
  })

  it('drops the retired Agent self-test lock from an existing canonical database without changing business data', () => {
    const root = mkdtempSync(join(tmpdir(), 'canonical-server-schema-'))
    cleanup.push(root)
    const db = new Database(join(root, 'existing.db'))
    db.exec(`
      CREATE TABLE __server_migrations (id TEXT PRIMARY KEY, applied_at INTEGER NOT NULL);
      INSERT INTO __server_migrations VALUES('0000_server_canonical',1);
      CREATE TABLE agents (id TEXT PRIMARY KEY);
      INSERT INTO agents VALUES('agent-sentinel');
      CREATE TABLE agentSelfTestLocks (agentId TEXT PRIMARY KEY REFERENCES agents(id), taskId TEXT NOT NULL, createdAt INTEGER NOT NULL);
      INSERT INTO agentSelfTestLocks VALUES('agent-sentinel','task-sentinel',1);
    `)

    migrateServerDatabase(db)

    expect(inspectCanonicalSchema(db).tables).not.toContain('agentSelfTestLocks')
    expect(db.prepare("SELECT id FROM agents WHERE id='agent-sentinel'").get()).toEqual({
      id: 'agent-sentinel',
    })
    expect(
      db
        .prepare("SELECT 1 FROM __server_migrations WHERE id='0001_remove_agent_self_test_locks'")
        .get(),
    ).toBeDefined()
    db.close()
  })

  it('fails closed without changing the real frozen daemon schema when it contains data', () => {
    const db = createLegacyDatabase()
    db.prepare(
      "INSERT INTO agents(id,display_name,provider_id,builtin_model,description,runtime_type,created_at,updated_at) VALUES('sentinel','','','','','claude',1,1)",
    ).run()
    const before = inspectCanonicalSchema(db)
    expect(() => migrateServerDatabase(db)).toThrow(/LegacySchemaContainsData:agents/)
    expect(inspectCanonicalSchema(db)).toEqual(before)
    expect(db.prepare("SELECT id FROM agents WHERE id='sentinel'").get()).toEqual({
      id: 'sentinel',
    })
    db.close()
  })
})
