import { spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import Database from 'better-sqlite3'
import { afterEach, describe, expect, it } from 'vitest'
import { migrateServerDatabase } from '../../src/db/migrations.js'
import { runV5Import } from '../../src/services/v5-import.js'
import { V5_SCHEMA } from '../fixtures/v5-schema.js'

const tsxBin = join(import.meta.dirname, '../../node_modules/.bin/tsx')
const script = join(import.meta.dirname, '../../scripts/verify-v5-import.ts')

const dirs: string[] = []

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function seedMinimalV5(db: Database.Database): void {
  db.exec(V5_SCHEMA)
  db.prepare(
    `INSERT INTO model_providers(id,env,created_at,updated_at) VALUES('p1','{}',1,1)`,
  ).run()
  db.prepare(
    `INSERT INTO repos(id,repo_type,git_url,branch,description,created_at,updated_at,subdirectory,local_path,allow_init_script,credential_ids,init_sh,workdir_cache_json)
     VALUES ('a-repo','git',NULL,NULL,'',1,1,NULL,NULL,0,'[]',NULL,NULL)`,
  ).run()
  db.prepare(
    `INSERT INTO agents(id,display_name,provider_id,created_at,updated_at,description,runtime_type,"order",builtin_model)
     VALUES ('glm52','','',1,1,'','claude',NULL,'')`,
  ).run()
  const insertTask = db.prepare(
    `INSERT INTO tasks(id,num,repo_id,title,status,agent_ids,last_event_id,related_ids,created_at,updated_at,closed_at,is_recurring,recurrence_rule,last_triggered_at,recurring_agent_ids,stage,dtstart,next_run_at,paused_agent_ids,description,referenced_repo_ids,workflow_stage,privileged_mode,credential_ids,executor_agent_id,reviewer_agent_id,auto_follow_up_enabled,auto_follow_up_last_activity_at)
     VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
  )
  insertTask.run(
    'a-repo_1',
    1,
    'a-repo',
    'first',
    'open',
    '["glm52"]',
    null,
    '[]',
    1,
    2,
    null,
    0,
    null,
    null,
    '[]',
    null,
    null,
    null,
    '[]',
    '',
    '[]',
    null,
    0,
    '[]',
    null,
    null,
    0,
    null,
  )
  insertTask.run(
    'a-repo_2',
    2,
    'a-repo',
    'second',
    'closed',
    '[]',
    null,
    '[]',
    3,
    4,
    4,
    0,
    null,
    null,
    '[]',
    'done',
    null,
    null,
    '[]',
    '',
    '[]',
    null,
    0,
    '[]',
    null,
    null,
    0,
    null,
  )
  db.prepare(
    `INSERT INTO task_events(id,task_id,type,author_id,author_type,created_at,content) VALUES (1,'a-repo_1','comment','boss','human',5,'hi')`,
  ).run()
}

interface DrillWorkspace {
  root: string
  v5Path: string
  v6Path: string
  attachments: string
}

function buildWorkspace(title: string): DrillWorkspace {
  const root = mkdtempSync(join(tmpdir(), `v5-verify-${title}-`))
  dirs.push(root)
  const v5 = new Database(join(root, 'v5.db'))
  seedMinimalV5(v5)
  v5.close()
  const v6 = new Database(join(root, 'v6.db'))
  migrateServerDatabase(v6)
  v6.prepare('INSERT INTO computers(name,createdAt,updatedAt) VALUES (?,?,?)').run('c', 1, 1)
  const computerId = (v6.prepare('SELECT id FROM computers').get() as { id: number }).id
  const attachments = join(root, 'attachments')
  runV5Import({
    target: v6,
    source: new Database(join(root, 'v5.db'), { readonly: true }),
    computerId,
    uploadsDirs: [join(root, 'uploads')],
    attachmentDir: attachments,
    now: 1,
    fs: {
      copyAttachment() {},
      removeAttachment() {},
      listUploadFiles() {
        return []
      },
    },
  })
  v6.close()
  return { root, v5Path: join(root, 'v5.db'), v6Path: join(root, 'v6.db'), attachments }
}

function runVerify(ws: DrillWorkspace, extraArgs: string[] = []) {
  return spawnSync(tsxBin, [
    script,
    '--db',
    ws.v6Path,
    '--snapshot',
    ws.v5Path,
    '--attachments',
    ws.attachments,
    ...extraArgs,
  ])
}

describe('verify-v5-import script exit codes', () => {
  it('exits 0 when the imported database matches the snapshot', () => {
    const ws = buildWorkspace('ok')
    const result = runVerify(ws, ['--uploads', join(ws.root, 'uploads')])
    expect(result.status).toBe(0)
  }, 120_000)

  it('exits non-zero with diagnostics when a sampled task diverges', () => {
    const ws = buildWorkspace('bad')
    const db = new Database(ws.v6Path)
    db.prepare('UPDATE tasks SET title=? WHERE id=1001').run('corrupted')
    db.close()
    const result = runVerify(ws, ['--uploads', join(ws.root, 'uploads')])
    expect(result.status).not.toBe(0)
    expect(String(result.stdout) + String(result.stderr)).toMatch(/MISMATCH|不一致/)
  }, 120_000)

  it('exits non-zero when a task reference diverges', () => {
    const ws = buildWorkspace('badref')
    const db = new Database(ws.v6Path)
    db.prepare('UPDATE tasks SET agentIds=? WHERE id=1001').run('[]')
    db.close()
    const result = runVerify(ws, ['--uploads', join(ws.root, 'uploads')])
    expect(result.status).not.toBe(0)
  }, 120_000)

  it('requires --uploads for attachment verification', () => {
    const ws = buildWorkspace('nouploads')
    const result = runVerify(ws)
    expect(result.status).not.toBe(0)
    expect(String(result.stderr)).toMatch(/uploads/)
  }, 120_000)
})
