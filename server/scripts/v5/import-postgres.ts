import { existsSync, readdirSync, rmSync } from 'node:fs'
import { sql } from 'drizzle-orm'
import type { PgTable } from 'drizzle-orm/pg-core'
import * as schema from '../../src/db/schema.js'
import { auditImportedReferences } from './audit-postgres.js'
import { buildAttachmentRows } from './import-attachments.js'
import { createImportContext } from './import-context.js'
import { buildEntityRows } from './import-entities.js'
import { emptyRows, type RunV5ImportOptions, type V5ImportReport } from './import-types.js'
import { buildWorkRows } from './import-work.js'

const MAX_PARAMETERS = 60_000
const MAX_BATCH_ROWS = 500

function assertEmptyAttachmentDir(path: string): void {
  if (existsSync(path) && readdirSync(path).length > 0)
    throw new Error(`Attachment directory must be empty: ${path}`)
}

async function assertEmptyDatabase(target: RunV5ImportOptions['target']): Promise<void> {
  const result = await target.execute<{ count: number }>(sql`
    SELECT (
      (SELECT count(*) FROM "computers") +
      (SELECT count(*) FROM "modelProviders") +
      (SELECT count(*) FROM "credentials") +
      (SELECT count(*) FROM "credentialFiles") +
      (SELECT count(*) FROM "memoryPools") +
      (SELECT count(*) FROM "agents") +
      (SELECT count(*) FROM "repos") +
      (SELECT count(*) FROM "memories") +
      (SELECT count(*) FROM "memoryReinforces") +
      (SELECT count(*) FROM "tasks") +
      (SELECT count(*) FROM "taskEvents") +
      (SELECT count(*) FROM "sessions") +
      (SELECT count(*) FROM "attachments") +
      (SELECT count(*) FROM "collections") +
      (SELECT count(*) FROM "pullRequests")
    )::int AS count
  `)
  if (Number(result.rows[0]?.count ?? 0) !== 0)
    throw new Error('PostgreSQL target business tables must be empty')
}

async function syncIdentitySequences(db: {
  execute(query: ReturnType<typeof sql>): PromiseLike<unknown>
}): Promise<void> {
  await db.execute(sql`
    DO $$
    DECLARE
      identity_column record;
      maximum_id bigint;
      sequence_name text;
    BEGIN
      FOR identity_column IN
        SELECT table_name, column_name
        FROM information_schema.columns
        WHERE table_schema = current_schema() AND identity_generation IS NOT NULL
      LOOP
        EXECUTE format('SELECT max(%I) FROM %I', identity_column.column_name, identity_column.table_name)
          INTO maximum_id;
        sequence_name := pg_get_serial_sequence(
          format('%I.%I', current_schema(), identity_column.table_name),
          identity_column.column_name
        );
        IF sequence_name IS NOT NULL THEN
          PERFORM setval(sequence_name, COALESCE(maximum_id, 1), maximum_id IS NOT NULL);
        END IF;
      END LOOP;
    END $$;
  `)
}

export function rowsPerBatch(columnCount: number): number {
  if (!Number.isInteger(columnCount) || columnCount <= 0)
    throw new Error('columnCount must be a positive integer')
  return Math.min(MAX_BATCH_ROWS, Math.floor(MAX_PARAMETERS / columnCount))
}

export async function runV5Import(options: RunV5ImportOptions): Promise<V5ImportReport> {
  if (options.computerName.trim() === '') throw new Error('computerName must not be empty')
  const integrity = options.source.pragma('integrity_check', { simple: true })
  if (integrity !== 'ok') throw new Error(`V5 SQLite integrity_check failed: ${String(integrity)}`)
  await assertEmptyDatabase(options.target)
  assertEmptyAttachmentDir(options.attachmentDir)

  const computerId = 1
  const now = options.now ?? Date.now()
  const { context, stubRepos } = createImportContext({
    source: options.source,
    computerId,
    now,
    computerName: options.computerName.trim(),
  })
  const rows = emptyRows()
  buildEntityRows(context, rows, { computerName: options.computerName.trim(), stubRepos })
  buildWorkRows(context, rows)

  try {
    buildAttachmentRows(context, rows, {
      uploadsDirs: options.uploadsDirs,
      attachmentDir: options.attachmentDir,
    })
    await options.target.transaction(async (tx) => {
      const insert = async <T extends PgTable>(
        table: T,
        values: Array<T['$inferInsert']>,
        columnCount: number,
      ) => {
        const size = rowsPerBatch(columnCount)
        for (let offset = 0; offset < values.length; offset += size)
          await tx.insert(table).values(values.slice(offset, offset + size))
      }
      await insert(schema.computers, rows.computers, 6)
      await insert(schema.modelProviders, rows.modelProviders, 6)
      await insert(schema.credentials, rows.credentials, 7)
      await insert(schema.credentialFiles, rows.credentialFiles, 8)
      await insert(schema.repos, rows.repos, 15)
      await insert(schema.memoryPools, rows.memoryPools, 6)
      await insert(schema.agents, rows.agents, 11)
      await insert(schema.tasks, rows.tasks, 26)
      await insert(schema.memories, rows.memories, 14)
      await insert(schema.taskEvents, rows.taskEvents, 13)
      await insert(schema.sessions, rows.sessions, 11)
      await insert(schema.attachments, rows.attachments, 7)
      await insert(schema.collections, rows.collections, 6)
      await insert(schema.pullRequests, rows.pullRequests, 16)
      await syncIdentitySequences(tx)
      await auditImportedReferences(tx, [...context.maps.deadAuthors.values()])
    })
  } catch (error) {
    rmSync(options.attachmentDir, { recursive: true, force: true })
    throw error
  }
  return context.report
}
