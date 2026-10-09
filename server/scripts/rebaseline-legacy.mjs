#!/usr/bin/env node
// 一次性转换：把 pre-squash 旧链升到 0061 的 Server 库转换到单条干净基线。
// 见 docs/release-build.md「存量库转换到干净基线」。默认 dry-run；--apply 才写。
// 依赖旧链镜像：/app/dist/secret-fields.js、/app/dist/secret-box.js、
// /app/dist/backfill-task-collaboration.js、drizzle-orm、pg。
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import pg from 'pg'

export const OLD_LAST_WHEN = 1791477352434
export const OLD_MIGRATION_COUNT = 62

export function parseArgs(argv) {
  const out = {
    apply: false,
    allowUnbackfilled: false,
    drizzleDir: '/app/drizzle',
    distDir: '/app/dist',
  }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === '--apply') out.apply = true
    else if (a === '--allow-unbackfilled') out.allowUnbackfilled = true
    else if (a === '--drizzle-dir') out.drizzleDir = argv[++i]
    else if (a === '--dist-dir') out.distDir = argv[++i]
    else if (a === '--database-url') out.databaseUrl = argv[++i]
    else throw new Error('unknown argument: ' + a)
  }
  return out
}

export function quoteIdent(name) {
  return '"' + String(name).replaceAll('"', '""') + '"'
}

export function readBaseline(drizzleDir) {
  const journal = JSON.parse(readFileSync(join(drizzleDir, 'meta', '_journal.json'), 'utf8'))
  const entries = Array.isArray(journal.entries) ? journal.entries : []
  if (entries.length !== 1) {
    throw new Error(
      'baseline journal must contain exactly one entry (found ' + entries.length + ')',
    )
  }
  const entry = entries[0]
  const sql = readFileSync(join(drizzleDir, entry.tag + '.sql'), 'utf8')
  return {
    tag: entry.tag,
    hash: createHash('sha256').update(sql).digest('hex'),
    folderMillis: entry.when,
  }
}

// 纯决策：返回 {action:'noop'|'apply'|'refuse', reason?}。
export function decideRebaseline(state) {
  if (
    state.rowCount === 1 &&
    state.lastWhen === state.baselineWhen &&
    !state.daemonEndpoint &&
    !state.isPinned
  ) {
    return { action: 'noop' }
  }
  if (state.rowCount !== OLD_MIGRATION_COUNT || state.lastWhen !== OLD_LAST_WHEN) {
    return {
      action: 'refuse',
      reason:
        'expected ' +
        OLD_MIGRATION_COUNT +
        ' migrations ending at ' +
        OLD_LAST_WHEN +
        ', found ' +
        state.rowCount +
        ' ending at ' +
        state.lastWhen +
        ' (upgrade with the pre-squash build first)',
    }
  }
  if (!state.daemonEndpoint || !state.isPinned) {
    return {
      action: 'refuse',
      reason: 'expected columns computers.daemonEndpoint and tasks.isPinned',
    }
  }
  if (!state.attachmentsOk) return { action: 'refuse', reason: state.attachmentsReason }
  if (!state.plaintextOk) return { action: 'refuse', reason: state.plaintextReason }
  if (!state.pinnedOk && !state.allowUnbackfilled) {
    return { action: 'refuse', reason: 'pinned backfill incomplete: ' + state.pinnedReason }
  }
  return { action: 'apply' }
}

async function moduleAt(distDir, file) {
  return await import(pathToFileURL(join(distDir, file)).href)
}

async function columnState(client) {
  const r = await client.query(
    "SELECT table_name, column_name FROM information_schema.columns WHERE table_schema='public' AND ((table_name='computers' AND column_name='daemonEndpoint') OR (table_name='tasks' AND column_name='isPinned'))",
  )
  const set = new Set(r.rows.map((x) => x.table_name + '.' + x.column_name))
  return {
    daemonEndpoint: set.has('computers.daemonEndpoint'),
    isPinned: set.has('tasks.isPinned'),
  }
}

async function checkAttachments(client) {
  const legacy = await client.query(
    "SELECT count(*)::int AS n FROM information_schema.columns WHERE table_schema='public' AND table_name='attachments' AND column_name='legacyId'",
  )
  if (legacy.rows[0].n !== 0) {
    return { ok: false, reason: 'attachments.legacyId exists; run migrate-attachment-ids first' }
  }
  const id = await client.query(
    "SELECT data_type FROM information_schema.columns WHERE table_schema='public' AND table_name='attachments' AND column_name='id'",
  )
  if (id.rows[0] === undefined || id.rows[0].data_type !== 'integer') {
    return { ok: false, reason: 'attachments.id is not integer' }
  }
  return { ok: true }
}

async function checkPlaintext(client, columns, box) {
  for (const target of columns) {
    const sql =
      'SELECT ' +
      quoteIdent(target.primaryKey) +
      ' AS pk, ' +
      quoteIdent(target.column) +
      ' AS value FROM ' +
      quoteIdent(target.table) +
      ' WHERE ' +
      quoteIdent(target.column) +
      ' IS NOT NULL AND ' +
      quoteIdent(target.column) +
      " <> ''"
    const r = await client.query(sql)
    for (const row of r.rows) {
      const v = row.value
      if (v == null || v === '') continue
      const inspection = box.inspect(v)
      if (inspection.kind === 'encrypted') {
        box.open(target.aad, v)
        continue
      }
      if (inspection.kind === 'unknown-scheme') {
        return {
          ok: false,
          reason: 'unknown scheme in ' + target.table + '.' + target.column,
        }
      }
      return { ok: false, reason: 'plaintext remains in ' + target.table + '.' + target.column }
    }
  }
  return { ok: true }
}

async function checkPinnedBackfill(distDir, client) {
  const { drizzle } = await import('drizzle-orm/node-postgres')
  const schema = await moduleAt(distDir, 'db/schema.js')
  const backfill = await moduleAt(distDir, 'backfill-task-collaboration.js')
  const orm = drizzle(client, { schema })
  const state = await backfill.loadTaskBackfillState(orm)
  const plan = backfill.planTaskCollaborationBackfill(state)
  if (plan.summary.pinnedRows > 0) {
    return {
      ok: false,
      reason: plan.summary.pinnedRows + ' pinned task(s) still missing pinnedAt',
    }
  }
  return { ok: true }
}

export async function run() {
  const args = parseArgs(process.argv.slice(2))
  const databaseUrl = args.databaseUrl ?? process.env.BEECODEAI_SERVER_DATABASE_URL
  if (!databaseUrl) throw new Error('BEECODEAI_SERVER_DATABASE_URL (or --database-url) is required')
  const baseline = readBaseline(args.drizzleDir)
  const secretFields = await moduleAt(args.distDir, 'secret-fields.js')
  const secretBox = await moduleAt(args.distDir, 'secret-box.js')

  const client = new pg.Client({ connectionString: databaseUrl })
  await client.connect()
  try {
    const row = await client.query(
      'SELECT count(*)::int AS n, max(created_at)::bigint AS last FROM __drizzle_migrations',
    )
    const columns = await columnState(client)
    const first = decideRebaseline({
      rowCount: row.rows[0].n,
      lastWhen: row.rows[0].last == null ? null : Number(row.rows[0].last),
      baselineWhen: Number(baseline.folderMillis),
      daemonEndpoint: columns.daemonEndpoint,
      isPinned: columns.isPinned,
      attachmentsOk: true,
      plaintextOk: true,
      pinnedOk: true,
      allowUnbackfilled: args.allowUnbackfilled,
    })
    if (first.action === 'noop') {
      console.log('rebaseline-legacy: already at clean baseline; nothing to do')
      return
    }
    if (first.action === 'refuse') throw new Error('refusing: ' + first.reason)

    const attachments = await checkAttachments(client)
    const plaintext = attachments.ok
      ? await checkPlaintext(client, secretFields.SECRET_COLUMNS, secretBox.createSecretBox())
      : { ok: false, reason: attachments.reason }
    const pinned =
      attachments.ok && plaintext.ok
        ? await checkPinnedBackfill(args.distDir, client)
        : { ok: false, reason: 'skipped' }
    const decision = decideRebaseline({
      rowCount: row.rows[0].n,
      lastWhen: row.rows[0].last == null ? null : Number(row.rows[0].last),
      baselineWhen: Number(baseline.folderMillis),
      daemonEndpoint: columns.daemonEndpoint,
      isPinned: columns.isPinned,
      attachmentsOk: attachments.ok,
      attachmentsReason: attachments.reason,
      plaintextOk: plaintext.ok,
      plaintextReason: plaintext.reason,
      pinnedOk: pinned.ok,
      pinnedReason: pinned.reason,
      allowUnbackfilled: args.allowUnbackfilled,
    })
    if (decision.action === 'refuse') throw new Error('refusing: ' + decision.reason)
    if (!args.apply) {
      console.log(
        'rebaseline-legacy: DRY-RUN ok; re-run with --apply to drop columns and reset __drizzle_migrations',
      )
      console.log(
        'rebaseline-legacy: baseline tag=' + baseline.tag + ' when=' + baseline.folderMillis,
      )
      return
    }
    await client.query('BEGIN')
    try {
      await client.query('ALTER TABLE "computers" DROP COLUMN "daemonEndpoint"')
      await client.query('ALTER TABLE "tasks" DROP COLUMN "isPinned"')
      await client.query('DELETE FROM __drizzle_migrations')
      await client.query('INSERT INTO __drizzle_migrations (hash, created_at) VALUES ($1, $2)', [
        baseline.hash,
        baseline.folderMillis,
      ])
      await client.query('COMMIT')
    } catch (error) {
      await client.query('ROLLBACK')
      throw error
    }
    const after = await client.query(
      'SELECT count(*)::int AS n, max(created_at)::bigint AS last FROM __drizzle_migrations',
    )
    console.log(
      'rebaseline-legacy: APPLIED migrations=' + after.rows[0].n + ' last=' + after.rows[0].last,
    )
  } finally {
    await client.end()
  }
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  run().catch((error) => {
    console.error(error instanceof Error ? error.message : error)
    process.exitCode = 1
  })
}
