/**
 * 首批记忆种子导入（记忆机制 v67，任务 43691）。
 *
 * 独立导入路径：跳过 draft/review 与写入校验（相似度/字段限额），整包以 quote + status=unverified 落库。
 * 只导 quote（提案 §15）；每个条目的 quoteEventId/sourceTexts[0] 作为唯一来源。
 * 默认 dry-run，--apply 才写入；按 sourceEventId 幂等（ON CONFLICT DO NOTHING）。
 * 放 src/ 是为了进生产镜像（scripts/ 不参与 server 构建）。
 *
 * 用法：node dist/import-memory-canon.js --file <canon.json> [--user-id 1] [--repo-id 29] [--apply]
 */

import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { and, eq, isNull } from 'drizzle-orm'
import { openDatabase, type ServerOrm } from './db/database.js'
import { memoryEntries, taskEvents } from './db/schema.js'
import { estimateTokens } from './services/token-estimator.js'

const NL = String.fromCharCode(10)

export interface CanonEntry {
  seq: number
  scope: 'user' | 'repo'
  eventIds?: number[]
  sourceTexts?: string[]
  content: string
  background: string
  /** 理论内涵：新种子用 exposition，兼容旧种子的 rationale */
  exposition?: string
  rationale?: string
  quoteEventId?: number
  reinforceEventIds?: number[]
  similarity?: number
  needsReview?: boolean
}
export interface CanonFile {
  name?: string
  entries: CanonEntry[]
}
interface PlannedInsert {
  seq: number
  eventId: number
  taskId: number
  sourceUserId: number
  scope: 'user' | 'repo'
  content: string
  background: string
  exposition: string
  sourceText: string
  tokenCount: number
  similarity: number | null
  needsReview: boolean
}
interface SkippedEntry {
  seq: number
  reason: string
}
export interface CanonPlan {
  entries: number
  inserts: PlannedInsert[]
  skipped: SkippedEntry[]
  needsReview: Array<{ seq: number; similarity: number | null }>
}

function argValue(args: readonly string[], name: string): string | undefined {
  const index = args.indexOf(name)
  if (index === -1) return undefined
  return args[index + 1]
}

export async function planCanonImport(
  orm: ServerOrm,
  canon: CanonFile,
  options: { userId: number; repoId: number | null },
): Promise<CanonPlan> {
  const inserts: PlannedInsert[] = []
  const skipped: SkippedEntry[] = []
  const needsReview: Array<{ seq: number; similarity: number | null }> = []
  for (const entry of canon.entries) {
    const seq = Number(entry.seq)
    if (entry.needsReview === true) needsReview.push({ seq, similarity: entry.similarity ?? null })
    const eventId = entry.quoteEventId ?? entry.eventIds?.[0]
    if (eventId === undefined) {
      skipped.push({ seq, reason: 'missing quote event' })
      continue
    }
    const sourceText = entry.sourceTexts?.[0]
    if (sourceText === undefined || sourceText.length === 0) {
      skipped.push({ seq, reason: 'missing source text' })
      continue
    }
    const exposition = entry.exposition ?? entry.rationale
    if (exposition === undefined || exposition.length === 0) {
      skipped.push({ seq, reason: 'missing exposition' })
      continue
    }
    if (entry.scope !== 'user' && entry.scope !== 'repo') {
      skipped.push({ seq, reason: 'invalid scope' })
      continue
    }
    if (entry.scope === 'repo' && options.repoId === null) {
      skipped.push({ seq, reason: 'repo scope requires --repo-id' })
      continue
    }
    const [event] = await orm.select().from(taskEvents).where(eq(taskEvents.id, eventId)).limit(1)
    if (!event) {
      skipped.push({ seq, reason: 'event not found: ' + eventId })
      continue
    }
    if (event.authorType !== 'human' || event.authorId === null || event.content === null) {
      skipped.push({ seq, reason: 'event is not a human comment: ' + eventId })
      continue
    }
    if (!event.content.includes(sourceText)) {
      skipped.push({ seq, reason: 'sourceText not verbatim in event ' + eventId })
      continue
    }
    const [existing] = await orm
      .select({ id: memoryEntries.id })
      .from(memoryEntries)
      .where(
        and(
          eq(memoryEntries.kind, 'quote'),
          eq(memoryEntries.sourceEventId, eventId),
          isNull(memoryEntries.deletedAt),
        ),
      )
      .limit(1)
    if (existing) {
      skipped.push({ seq, reason: 'already imported: ' + eventId })
      continue
    }
    inserts.push({
      seq,
      eventId,
      taskId: Number(event.taskId),
      sourceUserId: Number(event.authorId),
      scope: entry.scope,
      content: entry.content,
      background: entry.background,
      exposition,
      sourceText,
      tokenCount: estimateTokens(entry.content + exposition),
      similarity: entry.similarity ?? null,
      needsReview: entry.needsReview === true,
    })
  }
  return { entries: canon.entries.length, inserts, skipped, needsReview }
}

export async function applyCanonImport(
  orm: ServerOrm,
  plan: CanonPlan,
  options: { userId: number; repoId: number | null },
): Promise<number> {
  if (plan.inserts.length === 0) return 0
  const now = Date.now()
  let inserted = 0
  await orm.transaction(async (tx) => {
    for (const insert of plan.inserts) {
      const rows = await tx
        .insert(memoryEntries)
        .values({
          kind: 'quote',
          parentId: null,
          status: 'unverified',
          scope: insert.scope,
          repoId: insert.scope === 'repo' ? options.repoId : null,
          userId: insert.scope === 'user' ? options.userId : null,
          content: insert.content,
          background: insert.background,
          exposition: insert.exposition,
          tokenCount: insert.tokenCount,
          sourceEventId: insert.eventId,
          sourceTaskId: insert.taskId,
          sourceText: insert.sourceText,
          sourceUserId: insert.sourceUserId,
          createdAt: now,
          updatedAt: now,
        })
        .onConflictDoNothing()
        .returning({ id: memoryEntries.id })
      inserted += rows.length
    }
  })
  return inserted
}

export function formatCanonReport(
  plan: CanonPlan,
  options: { userId: number; repoId: number | null; apply: boolean },
): string {
  const lines: string[] = []
  lines.push('import-memory-canon ' + (options.apply ? 'APPLY' : 'DRY-RUN'))
  lines.push('user=' + options.userId + ' repo=' + (options.repoId ?? 'none'))
  lines.push(
    'entries=' +
      plan.entries +
      ' insertable=' +
      plan.inserts.length +
      ' skipped=' +
      plan.skipped.length,
  )
  for (const insert of plan.inserts.slice(0, 50))
    lines.push(
      'insert seq=' +
        insert.seq +
        ' event=' +
        insert.eventId +
        ' scope=' +
        insert.scope +
        ' similarity=' +
        (insert.similarity ?? 'n/a') +
        ' content=' +
        insert.content,
    )
  for (const item of plan.skipped.slice(0, 50))
    lines.push('skip seq=' + item.seq + ' reason=' + item.reason)
  for (const item of plan.needsReview)
    lines.push('needs-review seq=' + item.seq + ' similarity=' + (item.similarity ?? 'n/a'))
  if (!options.apply) lines.push('(dry-run：未写入；加 --apply 执行)')
  return lines.join(NL)
}

export async function runCanonImport(options: {
  orm: ServerOrm
  canon: CanonFile
  userId: number
  repoId: number | null
  apply: boolean
  write?: (value: string) => void
}): Promise<CanonPlan> {
  const write = options.write ?? ((value: string) => process.stdout.write(value + NL))
  const plan = await planCanonImport(options.orm, options.canon, {
    userId: options.userId,
    repoId: options.repoId,
  })
  write(
    formatCanonReport(plan, {
      userId: options.userId,
      repoId: options.repoId,
      apply: options.apply,
    }),
  )
  if (options.apply)
    await applyCanonImport(options.orm, plan, { userId: options.userId, repoId: options.repoId })
  return plan
}

async function main(): Promise<void> {
  const args = process.argv.slice(2)
  const file = argValue(args, '--file')
  if (!file) throw new Error('--file <canon.json> is required')
  const userId = Number(argValue(args, '--user-id') ?? '1')
  const repoIdArg = argValue(args, '--repo-id')
  const repoId = repoIdArg === undefined ? null : Number(repoIdArg)
  const canon = JSON.parse(readFileSync(file, 'utf8')) as CanonFile
  const database = await openDatabase()
  try {
    await runCanonImport({
      orm: database.orm,
      canon,
      userId,
      repoId,
      apply: args.includes('--apply'),
    })
  } finally {
    await database.close()
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1])
  main().catch((error) => {
    console.error(error instanceof Error ? error.message : error)
    process.exitCode = 1
  })
