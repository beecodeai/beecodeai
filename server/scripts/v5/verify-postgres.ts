import { createHash } from 'node:crypto'
import { existsSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import type Database from 'better-sqlite3'
import { asc, sql } from 'drizzle-orm'
import { attachmentRelativePath, parseAttachmentRef } from '../../src/attachment-ref.js'
import type { ServerOrm } from '../../src/db/database.js'
import * as schema from '../../src/db/schema.js'
import { auditImportedReferences } from './audit-postgres.js'
import { collectAttachmentRefs } from './import-attachments.js'
import { createImportContext } from './import-context.js'
import { buildEntityRows } from './import-entities.js'
import { emptyRows, type V5ImportReport } from './import-types.js'
import { buildWorkRows } from './import-work.js'

function sha256(path: string): string {
  return createHash('sha256').update(readFileSync(path)).digest('hex')
}

async function tableCount(target: ServerOrm, table: string): Promise<number> {
  const result = await target.execute<{ count: number }>(
    sql.raw(`SELECT count(*)::int AS count FROM "${table.replaceAll('"', '""')}"`),
  )
  return Number(result.rows[0]?.count ?? 0)
}

export async function verifyV5Import(options: {
  source: Database.Database
  target: ServerOrm
  attachmentDir: string
  computerName: string
  report: V5ImportReport
  now: number
}): Promise<void> {
  const { context, stubRepos } = createImportContext({
    source: options.source,
    computerId: options.report.computerId,
    now: options.now,
    computerName: options.computerName,
  })
  const expected = emptyRows()
  buildEntityRows(context, expected, { computerName: options.computerName, stubRepos })
  buildWorkRows(context, expected)

  await auditImportedReferences(
    options.target,
    options.report.deadAuthors.map((item) => item.tombstoneId),
  )
  const expectedCounts: Record<string, number> = {
    computers: 1,
    modelProviders: expected.modelProviders.length,
    credentials: expected.credentials.length,
    credentialFiles: expected.credentialFiles.length,
    repos: expected.repos.length,
    agents: expected.agents.length,
    memories: expected.memories.length,
    memoryReinforces: 0,
    tasks: expected.tasks.length,
    taskEvents: expected.taskEvents.length,
    sessions: expected.sessions.length,
    attachments: options.report.attachments.imported,
    collections: expected.collections.length,
    pullRequests: expected.pullRequests.length,
  }
  const mismatches: string[] = []
  for (const [table, expectedCount] of Object.entries(expectedCounts)) {
    const actual = await tableCount(options.target, table)
    if (actual !== expectedCount)
      mismatches.push(`${table}: expected=${expectedCount} actual=${actual}`)
  }

  const actualTasks = await options.target
    .select({
      id: schema.tasks.id,
      repoId: schema.tasks.repoId,
      title: schema.tasks.title,
      status: schema.tasks.status,
      lastEventId: schema.tasks.lastEventId,
      agentIds: schema.tasks.agentIds,
      relatedIds: schema.tasks.relatedIds,
      workflowStage: schema.tasks.workflowStage,
    })
    .from(schema.tasks)
    .orderBy(asc(schema.tasks.id))
  const expectedTasks = expected.tasks
    .map((row) => ({
      id: row.id,
      repoId: row.repoId,
      title: row.title,
      status: row.status,
      lastEventId: row.lastEventId ?? null,
      agentIds: row.agentIds ?? [],
      relatedIds: row.relatedIds ?? [],
      workflowStage: row.workflowStage ?? 'discussing',
    }))
    .sort((a, b) => Number(a.id) - Number(b.id))
  if (JSON.stringify(actualTasks) !== JSON.stringify(expectedTasks))
    mismatches.push('tasks field reconciliation failed')

  const actualEvents = await options.target
    .select({
      id: schema.taskEvents.id,
      taskId: schema.taskEvents.taskId,
      type: schema.taskEvents.type,
      authorId: schema.taskEvents.authorId,
      authorType: schema.taskEvents.authorType,
      authorTaskId: schema.taskEvents.authorTaskId,
      relatedTaskId: schema.taskEvents.relatedTaskId,
    })
    .from(schema.taskEvents)
    .orderBy(asc(schema.taskEvents.id))
  const expectedEvents = expected.taskEvents.map((row) => ({
    id: row.id,
    taskId: row.taskId,
    type: row.type,
    authorId: row.authorId ?? null,
    authorType: row.authorType,
    authorTaskId: row.authorTaskId ?? null,
    relatedTaskId: row.relatedTaskId ?? null,
  }))
  if (JSON.stringify(actualEvents) !== JSON.stringify(expectedEvents))
    mismatches.push('taskEvents reconciliation failed')

  for (const [label, actual, recorded] of [
    ['table counts', context.report.tables, options.report.tables],
    ['task event counts', context.report.taskEvents, options.report.taskEvents],
    ['agent counts', context.report.agents, options.report.agents],
    ['session counts', context.report.sessions, options.report.sessions],
    ['stub repos', context.report.stubRepos, options.report.stubRepos],
    ['dead authors', context.report.deadAuthors, options.report.deadAuthors],
    ['renamed names', context.report.renamedNames, options.report.renamedNames],
    [
      'dropped credential refs',
      context.report.droppedCredentialRefs,
      options.report.droppedCredentialRefs,
    ],
    [
      'dropped agent changes',
      context.report.droppedAgentChanges,
      options.report.droppedAgentChanges,
    ],
    ['mentions', context.report.mentions, options.report.mentions],
    ['id ranges', context.report.idRanges, options.report.idRanges],
  ] as const)
    if (JSON.stringify(actual) !== JSON.stringify(recorded))
      mismatches.push(`${label} reconciliation failed`)

  const sourceAttachmentRefs = [...collectAttachmentRefs(context).keys()].sort()
  const recordedAttachmentRefs = [
    ...Object.keys(options.report.attachments.sha256),
    ...options.report.attachments.missingRefs,
    ...options.report.attachments.oversizedRefs,
  ].sort()
  if (JSON.stringify(sourceAttachmentRefs) !== JSON.stringify(recordedAttachmentRefs))
    mismatches.push('attachment reference reconciliation failed')
  if (
    options.report.attachments.imported !== Object.keys(options.report.attachments.sha256).length ||
    options.report.attachments.missing !== options.report.attachments.missingRefs.length ||
    options.report.attachments.oversized !== options.report.attachments.oversizedRefs.length ||
    JSON.stringify(Object.keys(options.report.attachments.oversizedSizeBytes).sort()) !==
      JSON.stringify([...options.report.attachments.oversizedRefs].sort())
  )
    mismatches.push('attachment report counts failed')

  const attachmentRows = await options.target.select().from(schema.attachments)
  const rowsById = new Map(attachmentRows.map((row) => [row.id, row]))
  for (const [ref, expectedHash] of Object.entries(options.report.attachments.sha256)) {
    const location = parseAttachmentRef(ref)
    const path = join(options.attachmentDir, attachmentRelativePath(location))
    const row = rowsById.get(location.id)
    if (!row || !existsSync(path)) {
      mismatches.push(`attachment missing: ${ref}`)
      continue
    }
    if (row.sizeBytes !== statSync(path).size || sha256(path) !== expectedHash)
      mismatches.push(`attachment mismatch: ${ref}`)
  }
  if (mismatches.length > 0)
    throw new Error(`V5 import verification failed: ${mismatches.join('; ')}`)
}

const IDENTITY_TABLES = [
  'computers',
  'modelProviders',
  'credentials',
  'credentialFiles',
  'repos',
  'agents',
  'tasks',
  'memories',
  'taskEvents',
  'sessions',
  'collections',
  'pullRequests',
] as const

async function verifyIdentitySequences(target: ServerOrm): Promise<string[]> {
  const mismatches: string[] = []
  for (const table of IDENTITY_TABLES) {
    const escaped = table.replaceAll('"', '""')
    const maxResult = await target.execute<{ maximum: number | null }>(
      sql.raw(`SELECT max(id)::int AS maximum FROM "${escaped}"`),
    )
    const sequenceResult = await target.execute<{ lastValue: string }>(
      sql.raw(`SELECT last_value::text AS "lastValue" FROM "${escaped}_id_seq"`),
    )
    const maximum = maxResult.rows[0]?.maximum ?? null
    const lastValue = Number(sequenceResult.rows[0]?.lastValue ?? 0)
    if (maximum !== null && lastValue < maximum)
      mismatches.push(`${table}: max=${maximum} sequence=${lastValue}`)
  }
  return mismatches
}

function packagedExpectedCounts(report: V5ImportReport): Record<string, number> {
  const counts: Record<string, number> = { computers: 1, memoryReinforces: 0 }
  for (const row of report.tables)
    counts[row.table] = row.imported + (row.table === 'repos' ? report.stubRepos.length : 0)
  counts.agents = report.agents.imported
  counts.taskEvents = report.taskEvents.imported
  counts.sessions = report.sessions.imported
  counts.attachments = report.attachments.imported
  return counts
}

export async function verifyPackagedTarget(options: {
  target: ServerOrm
  attachmentDir: string
  report: V5ImportReport
}): Promise<void> {
  const mismatches: string[] = []
  await auditImportedReferences(
    options.target,
    options.report.deadAuthors.map((item) => item.tombstoneId),
  )
  for (const [table, expected] of Object.entries(packagedExpectedCounts(options.report))) {
    const actual = await tableCount(options.target, table)
    if (actual !== expected) mismatches.push(`${table}: expected=${expected} actual=${actual}`)
  }
  const computers = await options.target
    .select({ id: schema.computers.id, name: schema.computers.name })
    .from(schema.computers)
  if (
    computers.length !== 1 ||
    computers[0]?.id !== options.report.computerId ||
    computers[0]?.name !== options.report.computerName
  )
    mismatches.push('computer anchor mismatch')

  const attachmentRows = await options.target.select().from(schema.attachments)
  const rowsById = new Map(attachmentRows.map((row) => [row.id, row]))
  if (Object.keys(options.report.attachments.sha256).length !== options.report.attachments.imported)
    mismatches.push('attachment manifest count mismatch')
  for (const [ref, expectedHash] of Object.entries(options.report.attachments.sha256)) {
    const location = parseAttachmentRef(ref)
    const path = join(options.attachmentDir, attachmentRelativePath(location))
    const row = rowsById.get(location.id)
    if (!row || !existsSync(path)) {
      mismatches.push(`attachment missing: ${ref}`)
      continue
    }
    if (row.extension !== location.extension || row.sizeBytes !== statSync(path).size)
      mismatches.push(`attachment metadata mismatch: ${ref}`)
    else if (sha256(path) !== expectedHash) mismatches.push(`attachment sha256 mismatch: ${ref}`)
  }
  mismatches.push(...(await verifyIdentitySequences(options.target)))
  if (mismatches.length > 0)
    throw new Error(`Packaged target verification failed: ${mismatches.join('; ')}`)
}
