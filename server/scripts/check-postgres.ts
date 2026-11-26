import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { readdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { generateDrizzleJson, generateMigration } from 'drizzle-kit/api'
import { Client } from 'pg'
import { openDatabase } from '../src/db/database.js'
import * as schema from '../src/db/schema.js'
import {
  findAppliedMigrationViolations,
  findBaselineWhenIncrease,
} from './db/migration-immutability.js'
import { createManagedDatabase, dropManagedDatabase } from './db/provisioning.js'

// 已合入迁移的删除/改写：纯仓库/git 校验，先于任何数据库连接执行。
// 门禁只判断「改了没有」，判断不了「该不该改」：这里只警告，是否接受由 review 确认
// （撤销没发版的迁移、重建基线都属于允许的维护动作）。真正会 fail 的是下面与
// schema.ts / 快照 / 链尾的结构性不一致。
const repoRoot = execFileSync('git', ['rev-parse', '--show-toplevel'], {
  cwd: import.meta.dirname,
  encoding: 'utf8',
}).trim()
const migrationWarnings = findAppliedMigrationViolations({ repoRoot, baseRef: 'origin/main' })
if (migrationWarnings.length > 0) {
  console.warn('db:check WARN: 已合入的迁移被删除/改写（review 确认后放行）:')
  for (const warning of migrationWarnings) console.warn(`  - ${warning}`)
  console.warn(
    '  撤销没发版的迁移：删迁移文件并把 journal 回退到原条目；重建基线：when 用部署库的锚点（最后一条已发版的迁移）。',
  )
}
const baselineWhenIncrease = findBaselineWhenIncrease({ repoRoot, baseRef: 'origin/main' })
if (baselineWhenIncrease)
  console.warn(`db:check WARN: 基线锚点调大，停在旧锚点的库会重放基线：${baselineWhenIncrease}`)

const adminUrl = process.env.PG_DATABASE_URL
const appUrl = process.env.PG_APP_DATABASE_URL
if (!adminUrl || !appUrl) throw new Error('PG_DATABASE_URL and PG_APP_DATABASE_URL are required')

const schemaModule = schema as unknown as Record<string, unknown>

// Structural dump of the `public` schema, normalized through pg_catalog so two databases can be
// compared regardless of how their DDL was written. `__drizzle_migrations` is the migrator bookkeeping
// table and is not part of the application schema.
const CATALOG_SQL = `
SELECT kind, table_name, name, detail, extra FROM (
  SELECT 'column' AS kind, c.relname AS table_name, a.attname AS name,
    format_type(a.atttypid, a.atttypmod) AS detail,
    concat(a.attnotnull, '|', COALESCE(pg_get_expr(ad.adbin, ad.adrelid), ''), '|', a.attidentity, '|', a.attgenerated) AS extra
  FROM pg_attribute a
  JOIN pg_class c ON c.oid = a.attrelid
  JOIN pg_namespace n ON n.oid = c.relnamespace
  LEFT JOIN pg_attrdef ad ON ad.adrelid = a.attrelid AND ad.adnum = a.attnum
  WHERE n.nspname = 'public' AND c.relkind IN ('r','p') AND a.attnum > 0 AND NOT a.attisdropped
    AND c.relname <> '__drizzle_migrations'
  UNION ALL
  SELECT 'constraint', c.relname, con.conname, pg_get_constraintdef(con.oid), ''
  FROM pg_constraint con
  JOIN pg_class c ON c.oid = con.conrelid
  JOIN pg_namespace n ON n.oid = c.relnamespace
  WHERE n.nspname = 'public' AND c.relname <> '__drizzle_migrations'
    -- NOT NULL 约束从 PG18 起才写入 pg_constraint，且改列名时约束名不跟随；
    -- 可空性已由上面的 attnotnull 覆盖，这里只比有语义的约束。
    AND con.contype <> 'n'
  UNION ALL
  SELECT 'index', tablename, indexname, indexdef, ''
  FROM pg_indexes
  WHERE schemaname = 'public' AND tablename <> '__drizzle_migrations'
) t
ORDER BY kind, table_name, name, detail, extra
`

async function withClient<T>(url: string, fn: (client: Client) => Promise<T>): Promise<T> {
  const client = new Client({ connectionString: url })
  await client.connect()
  try {
    return await fn(client)
  } finally {
    await client.end()
  }
}

async function dumpCatalog(url: string): Promise<string[]> {
  return withClient(url, async (client) => {
    const result = await client.query(CATALOG_SQL)
    return result.rows.map(
      (row) => `${row.kind}\t${row.table_name}\t${row.name}\t${row.detail}\t${row.extra}`,
    )
  })
}

function catalogDiff(reference: string[], candidate: string[]) {
  const referenceSet = new Set(reference)
  const candidateSet = new Set(candidate)
  return {
    onlyReference: reference.filter((row) => !candidateSet.has(row)),
    onlyCandidate: candidate.filter((row) => !referenceSet.has(row)),
  }
}

const failures: string[] = []
function fail(message: string): void {
  failures.push(message)
  console.error(`db:check FAIL: ${message}`)
}

const suffix = randomUUID().replaceAll('-', '').slice(0, 12)
const migrationsDatabase = `beecodeai_check_m${suffix}`
const schemaDatabase = `beecodeai_check_s${suffix}`
try {
  const migrationsUrl = await createManagedDatabase({
    adminUrl,
    appUrl,
    databaseName: migrationsDatabase,
  })
  const schemaUrl = await createManagedDatabase({
    adminUrl,
    appUrl,
    databaseName: schemaDatabase,
  })

  // 1. Fresh database upgraded from 0000 to latest with the real migrator.
  const database = await openDatabase(migrationsUrl)
  await database.close()

  // 2. Reference database built directly from schema.ts.
  const schemaStatements = await generateMigration(
    generateDrizzleJson({}) as never,
    generateDrizzleJson(schemaModule) as never,
  )
  await withClient(schemaUrl, async (client) => {
    for (const statement of schemaStatements) await client.query(statement)
  })

  // 3. Sequential migrations must produce exactly the schema.ts structure.
  const migrationsCatalog = await dumpCatalog(migrationsUrl)
  const schemaCatalog = await dumpCatalog(schemaUrl)
  const structuralDiff = catalogDiff(migrationsCatalog, schemaCatalog)
  if (structuralDiff.onlyReference.length || structuralDiff.onlyCandidate.length) {
    fail(
      `migration result differs from schema.ts (only-migrations=${structuralDiff.onlyReference.length}, only-schema=${structuralDiff.onlyCandidate.length})`,
    )
    for (const row of structuralDiff.onlyReference.slice(0, 20))
      console.error(`  only-migrations: ${row}`)
    for (const row of structuralDiff.onlyCandidate.slice(0, 20))
      console.error(`  only-schema: ${row}`)
  }

  // 4. Positive control: the comparison above must detect an injected structural difference.
  await withClient(migrationsUrl, (client) =>
    client.query('ALTER TABLE "users" ADD COLUMN "__drift_probe" text'),
  )
  const driftedCatalog = await dumpCatalog(migrationsUrl)
  if (catalogDiff(driftedCatalog, schemaCatalog).onlyReference.length === 0)
    fail('positive control did not detect an injected column (comparison is blind)')

  // 5. `drizzle-kit generate` only reads the last snapshot, so meta keeps just the tip. Keeping
  //    older snapshots would add a full ~3k line file to every migration commit; replacing the tip
  //    lets git show the change incrementally. The tip must still match schema.ts.
  const metaDirectory = join(import.meta.dirname, '../drizzle/meta')
  const journal = JSON.parse(await readFile(join(metaDirectory, '_journal.json'), 'utf8')) as {
    entries: Array<{ tag: string }>
  }
  const tipTag = journal.entries.at(-1)?.tag
  if (!tipTag) {
    fail('drizzle journal has no entries')
  } else {
    const snapshotFiles = (await readdir(metaDirectory)).filter((file) =>
      file.endsWith('_snapshot.json'),
    )
    if (snapshotFiles.length !== 1 || snapshotFiles[0] !== `${tipTag}_snapshot.json`)
      fail(
        `drizzle meta must keep only the tip snapshot ${tipTag}_snapshot.json (found: ${snapshotFiles.join(', ') || 'none'})`,
      )
    else {
      const tip = JSON.parse(await readFile(join(metaDirectory, snapshotFiles[0]), 'utf8'))
      const current = generateDrizzleJson(schemaModule, tip.id)
      const staleStatements = await generateMigration(tip as never, current as never)
      if (staleStatements.length)
        fail(
          `tip snapshot ${snapshotFiles[0]} is stale (drizzle-kit generate would emit ${staleStatements.length} statements)`,
        )
    }
  }
} finally {
  await dropManagedDatabase({ adminUrl, databaseName: schemaDatabase })
  await dropManagedDatabase({ adminUrl, databaseName: migrationsDatabase })
}

if (failures.length > 0) process.exitCode = 1
else console.log('db:check ok: migrations, schema.ts and the snapshot tip are consistent')
