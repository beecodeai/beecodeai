import { spawnSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import Database from 'better-sqlite3'
import { eq } from 'drizzle-orm'
import { openDatabase } from '../src/db/database.js'
import * as schema from '../src/db/schema.js'
import { V5_SCHEMA } from '../tests/fixtures/v5-schema.js'
import { createManagedDatabase, dropManagedDatabase } from './db/provisioning.js'
import { runV5Import } from './v5/import-postgres.js'
import { packageV5Import } from './v5/package.js'
import { writeReports } from './v5/report.js'
import { verifyPackagedTarget, verifyV5Import } from './v5/verify-postgres.js'

const adminUrl = process.env.PG17_DATABASE_URL
const appUrl = process.env.PG17_APP_DATABASE_URL
if (!adminUrl || !appUrl)
  throw new Error('PG17_DATABASE_URL and PG17_APP_DATABASE_URL are required')
const suffix = randomUUID().replaceAll('-', '').slice(0, 12)
const sourceDatabaseName = `beecodeai_v5_accept_${suffix}`
const restoreDatabaseName = `beecodeai_v5_restore_${suffix}`
const root = join(process.cwd(), 'tmp', `v5-import-accept-${suffix}`)
const snapshotPath = join(root, 'v5.db')
const uploadsDir = join(root, 'uploads')
const attachmentDir = join(root, 'attachments')
const restoredAttachments = join(root, 'restored-attachments')
const reportJson = join(root, 'migration-report.json')
const reportMarkdown = join(root, 'migration-report.md')
const deliveryDir = join(root, 'delivery')
const attachmentRef = '20260801/019ed118-5560-70ba-bf51-695eeca23abe.png'
const now = 1_786_800_000_000

function seedFixture(db: Database.Database): void {
  db.exec(V5_SCHEMA)
  db.prepare(
    `INSERT INTO model_providers(id,env,"order",created_at,updated_at) VALUES('provider','{}',1,1,1)`,
  ).run()
  db.prepare(
    `INSERT INTO repos(id,repo_type,git_url,branch,description,created_at,updated_at,allow_init_script,credential_ids)
     VALUES('repo','git','git@example/repo.git','main','',1,1,0,'[]')`,
  ).run()
  db.prepare(
    `INSERT INTO agents(id,display_name,provider_id,created_at,updated_at,description,runtime_type,"order",builtin_model)
     VALUES('agent','Agent','provider',1,1,'','invalid-runtime',1,'')`,
  ).run()
  db.prepare(
    `INSERT INTO tasks(id,num,repo_id,title,status,agent_ids,last_event_id,related_ids,created_at,updated_at,is_recurring,recurring_agent_ids,paused_agent_ids,description,referenced_repo_ids,privileged_mode,credential_ids,executor_agent_id,auto_follow_up_enabled)
     VALUES('ghost_1',1,'ghost','Fixture','open','["agent"]',1,'[]',1,2,0,'[]','[]',?,'[]',0,'[]','agent',0)`,
  ).run(`![fixture](attachment://${attachmentRef})`)
  db.prepare(
    `INSERT INTO task_events(id,task_id,type,author_id,author_type,created_at,content)
     VALUES(1,'ghost_1','task_created','boss','human',1,'created')`,
  ).run()
  db.prepare(
    `INSERT INTO task_events(id,task_id,type,author_id,author_type,created_at)
     VALUES(2,'ghost_1','stage_changed','','system',2)`,
  ).run()
  db.prepare(
    `INSERT INTO sessions(id,task_id,agent_id,workdir,created_at,ended_at,last_consumed_event_id,runtime_type,ended_reason)
     VALUES('session','ghost_1','agent','/work',1,2,1,'claude','abandoned')`,
  ).run()
}

function pgEnv(urlText: string): NodeJS.ProcessEnv {
  const url = new URL(urlText)
  return {
    ...process.env,
    PGHOST: url.hostname,
    PGPORT: url.port || '5432',
    PGUSER: decodeURIComponent(url.username),
    PGPASSWORD: decodeURIComponent(url.password),
    PGDATABASE: decodeURIComponent(url.pathname.slice(1)),
  }
}

function run(command: string, args: string[], env = process.env): void {
  const result = spawnSync(command, args, { env, encoding: 'utf8' })
  if (result.status !== 0)
    throw new Error(`${command} failed: ${(result.stderr || result.stdout).trim()}`)
}

mkdirSync(join(uploadsDir, '20260801'), { recursive: true })
writeFileSync(join(uploadsDir, attachmentRef), 'fixture attachment')
const source = new Database(snapshotPath)
seedFixture(source)
let sourceUrl: string | undefined
let restoreUrl: string | undefined
try {
  sourceUrl = await createManagedDatabase({ adminUrl, appUrl, databaseName: sourceDatabaseName })
  const database = await openDatabase(sourceUrl)
  try {
    let failed = false
    try {
      await runV5Import({
        source,
        target: database.orm,
        computerName: 'fixture-computer',
        uploadsDirs: [uploadsDir],
        attachmentDir,
        now,
      })
    } catch {
      failed = true
    }
    if (!failed) throw new Error('Expected reference-audit failure did not occur')
    const taskRows = await database.orm.select().from(schema.tasks)
    if (taskRows.length !== 0 || existsSync(attachmentDir))
      throw new Error('Failed import left database rows or attachment staging')

    source.prepare(`UPDATE agents SET runtime_type='claude' WHERE id='agent'`).run()
    const report = await runV5Import({
      source,
      target: database.orm,
      computerName: 'fixture-computer',
      uploadsDirs: [uploadsDir],
      attachmentDir,
      now,
    })
    await verifyV5Import({
      source,
      target: database.orm,
      attachmentDir,
      computerName: report.computerName,
      report,
      now: report.importedAt,
    })
    let repeated = false
    try {
      await runV5Import({
        source,
        target: database.orm,
        computerName: 'fixture-computer',
        uploadsDirs: [uploadsDir],
        attachmentDir,
        now,
      })
    } catch {
      repeated = true
    }
    if (!repeated) throw new Error('Repeated import was not rejected')
    const inserted = await database.orm
      .insert(schema.computers)
      .values({ name: 'sequence-check', createdAt: now, updatedAt: now })
      .returning({ id: schema.computers.id })
    if ((inserted[0]?.id ?? 0) <= report.computerId)
      throw new Error('Computer identity was not repaired')
    await database.orm.delete(schema.computers).where(eq(schema.computers.name, 'sequence-check'))
    writeReports(report, reportJson, reportMarkdown)
    await verifyPackagedTarget({ target: database.orm, attachmentDir, report })
    packageV5Import({
      databaseUrl: sourceUrl,
      attachmentDir,
      reportJson,
      reportMarkdown,
      outputDir: deliveryDir,
      pgDump: {
        executable: 'docker',
        prefixArgs: [
          'run',
          '-i',
          '--user',
          `${process.getuid?.() ?? 0}:${process.getgid?.() ?? 0}`,
          '--rm',
          '--network',
          'host',
          '-v',
          `${deliveryDir}:/output`,
          '-e',
          'PGHOST',
          '-e',
          'PGPORT',
          '-e',
          'PGUSER',
          '-e',
          'PGPASSWORD',
          '-e',
          'PGDATABASE',
          'postgres:17-bookworm',
          'pg_dump',
        ],
        outputFile: '/output/beecodeai-v5-postgresql17.dump',
      },
    })
  } finally {
    await database.close()
  }

  restoreUrl = await createManagedDatabase({ adminUrl, appUrl, databaseName: restoreDatabaseName })
  run(
    'docker',
    [
      'run',
      '-i',
      '--rm',
      '--network',
      'host',
      '-v',
      `${deliveryDir}:/delivery:ro`,
      '-e',
      'PGHOST',
      '-e',
      'PGPORT',
      '-e',
      'PGUSER',
      '-e',
      'PGPASSWORD',
      '-e',
      'PGDATABASE',
      'postgres:17-bookworm',
      'pg_restore',
      '--dbname',
      restoreDatabaseName,
      '--single-transaction',
      '--exit-on-error',
      '--no-owner',
      '--no-acl',
      '/delivery/beecodeai-v5-postgresql17.dump',
    ],
    pgEnv(restoreUrl),
  )
  mkdirSync(restoredAttachments, { recursive: true })
  run('tar', [
    '-C',
    restoredAttachments,
    '-xzf',
    join(deliveryDir, 'beecodeai-v5-attachments.tar.gz'),
  ])
  const restored = await openDatabase(restoreUrl)
  try {
    const report = JSON.parse(readFileSync(reportJson, 'utf8'))
    await verifyPackagedTarget({ target: restored.orm, attachmentDir: restoredAttachments, report })
  } finally {
    await restored.close()
  }
  console.log('V5 SQLite → PostgreSQL 17 acceptance completed successfully')
} finally {
  source.close()
  if (restoreUrl) await dropManagedDatabase({ adminUrl, databaseName: restoreDatabaseName })
  if (sourceUrl) await dropManagedDatabase({ adminUrl, databaseName: sourceDatabaseName })
  rmSync(root, { recursive: true, force: true })
}
