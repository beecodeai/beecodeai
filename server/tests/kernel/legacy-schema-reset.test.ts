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
      'agentSelfTestLocks',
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
