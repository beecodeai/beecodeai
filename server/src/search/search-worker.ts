import { and, asc, eq, inArray, isNull, lt, lte, notExists, sql } from 'drizzle-orm'
import { attachmentFilePath } from '../attachment-ref.js'
import type { ServerOrm } from '../db/database.js'
import { attachments, repos, searchOutbox, taskEvents, tasks, teams } from '../db/schema.js'
import { isIndexableAttachment, readAttachmentText } from './attachment-text.js'
import { MeilisearchError } from './meilisearch-client.js'
import {
  attachmentSearchDocument,
  eventSearchDocument,
  type SearchDocument,
  taskSearchDocument,
} from './search-documents.js'

export interface SearchWriter {
  /** 活跃索引名（与 client 同源），worker 不再自带硬编码。 */
  readonly indexName: string
  addDocuments(indexUid: string, documents: SearchDocument[]): Promise<number>
}

type Work = typeof searchOutbox.$inferSelect
type PreparedWork = { work: Work; document: SearchDocument | null }

export class SearchOutboxWorker {
  private readonly now: () => number
  private readonly retryBaseMs: number
  private readonly retryMaxMs: number

  private readonly indexName: string
  private readonly attachmentDir: string

  constructor(
    private readonly db: ServerOrm,
    private readonly writer: SearchWriter,
    options: {
      indexName?: string
      attachmentDir: string
      now?: () => number
      retryBaseMs?: number
      retryMaxMs?: number
    },
  ) {
    this.now = options.now ?? Date.now
    this.retryBaseMs = options.retryBaseMs ?? 1_000
    this.retryMaxMs = options.retryMaxMs ?? 60_000
    this.indexName = options.indexName ?? writer.indexName
    this.attachmentDir = options.attachmentDir
  }

  async processOnce(): Promise<number> {
    const selected = await this.db
      .select()
      .from(searchOutbox)
      .where(lte(searchOutbox.availableAt, this.now()))
      .orderBy(asc(searchOutbox.availableAt), asc(searchOutbox.id))
      .limit(100)
    if (selected.length === 0) return 0

    const latest = new Map<string, Work>()
    for (const row of selected) latest.set(`${row.kind}:${row.sourceId}`, row)
    const prepared = await this.prepare([...latest.values()])
    const documents = prepared.flatMap((item) => (item.document ? [item.document] : []))
    if (documents.length === 0) {
      await Promise.all(prepared.map((item) => this.complete(item.work)))
      return selected.length
    }

    try {
      await this.writer.addDocuments(this.indexName, documents)
      await Promise.all(prepared.map((item) => this.complete(item.work)))
    } catch (error) {
      if (error instanceof MeilisearchError && error.explicitTaskFailure) {
        for (let index = 0; index < prepared.length; index += 1) {
          const item = prepared[index]
          if (!item) continue
          if (!item.document) {
            await this.complete(item.work)
            continue
          }
          try {
            await this.writer.addDocuments(this.indexName, [item.document])
            await this.complete(item.work)
          } catch (itemError) {
            const code = errorCode(itemError)
            await this.fail(item.work, code)
            if (!(itemError instanceof MeilisearchError && itemError.explicitTaskFailure)) {
              await Promise.all(
                prepared.slice(index + 1).map((remaining) => this.fail(remaining.work, code)),
              )
              break
            }
          }
        }
      } else {
        const code = errorCode(error)
        await Promise.all(prepared.map((item) => this.fail(item.work, code)))
      }
    }
    return selected.length
  }

  private async prepare(work: Work[]): Promise<PreparedWork[]> {
    const taskIds = work.filter((item) => item.kind === 'task').map((item) => item.sourceId)
    const eventIds = work.filter((item) => item.kind === 'event').map((item) => item.sourceId)
    const attachmentIds = work
      .filter((item) => item.kind === 'attachment')
      .map((item) => item.sourceId)
    const taskRows =
      taskIds.length === 0
        ? []
        : await this.db
            .select({
              id: tasks.id,
              teamId: tasks.teamId,
              repoId: tasks.repoId,
              title: tasks.title,
              description: tasks.description,
              createdAt: tasks.createdAt,
            })
            .from(tasks)
            .innerJoin(teams, eq(teams.id, tasks.teamId))
            .where(
              and(
                inArray(tasks.id, taskIds),
                eq(teams.isSystem, false),
                isNull(teams.deletedAt),
                notExists(
                  this.db
                    .select({ id: repos.id })
                    .from(repos)
                    .where(and(eq(repos.id, tasks.repoId), sql`${repos.deletedAt} IS NOT NULL`)),
                ),
              ),
            )
    const eventRows =
      eventIds.length === 0
        ? []
        : await this.db
            .select({
              id: taskEvents.id,
              taskId: taskEvents.taskId,
              teamId: tasks.teamId,
              repoId: tasks.repoId,
              content: taskEvents.content,
              createdAt: taskEvents.createdAt,
            })
            .from(taskEvents)
            .innerJoin(tasks, eq(tasks.id, taskEvents.taskId))
            .innerJoin(teams, eq(teams.id, tasks.teamId))
            .where(
              and(
                inArray(taskEvents.id, eventIds),
                eq(teams.isSystem, false),
                isNull(teams.deletedAt),
                notExists(
                  this.db
                    .select({ id: repos.id })
                    .from(repos)
                    .where(and(eq(repos.id, tasks.repoId), sql`${repos.deletedAt} IS NOT NULL`)),
                ),
              ),
            )
    const attachmentRows =
      attachmentIds.length === 0
        ? []
        : await this.db
            .select({
              id: attachments.id,
              taskId: attachments.taskId,
              filename: attachments.filename,
              extension: attachments.extension,
              createdAt: attachments.createdAt,
              teamId: tasks.teamId,
              repoId: tasks.repoId,
            })
            .from(attachments)
            .innerJoin(tasks, eq(tasks.id, attachments.taskId))
            .innerJoin(teams, eq(teams.id, tasks.teamId))
            .where(
              and(
                inArray(attachments.id, attachmentIds),
                eq(teams.isSystem, false),
                isNull(teams.deletedAt),
                notExists(
                  this.db
                    .select({ id: repos.id })
                    .from(repos)
                    .where(and(eq(repos.id, tasks.repoId), sql`${repos.deletedAt} IS NOT NULL`)),
                ),
              ),
            )
    const taskById = new Map(taskRows.map((row) => [row.id, taskSearchDocument(row)]))
    const eventById = new Map(eventRows.map((row) => [row.id, eventSearchDocument(row)]))
    const attachmentById = new Map<number, SearchDocument>()
    for (const row of attachmentRows) {
      if (row.taskId === null || !isIndexableAttachment(row.filename)) continue
      const content = await readAttachmentText(
        row.filename,
        attachmentFilePath(this.attachmentDir, row),
        row.id,
      )
      if (!content) continue
      attachmentById.set(
        row.id,
        attachmentSearchDocument({
          id: row.id,
          taskId: row.taskId,
          teamId: row.teamId,
          repoId: row.repoId,
          createdAt: row.createdAt,
          content,
        }),
      )
    }
    return work.map((item) => ({
      work: item,
      document:
        item.kind === 'task'
          ? (taskById.get(item.sourceId) ?? null)
          : item.kind === 'event'
            ? (eventById.get(item.sourceId) ?? null)
            : (attachmentById.get(item.sourceId) ?? null),
    }))
  }

  private async complete(work: Work): Promise<void> {
    await this.db
      .delete(searchOutbox)
      .where(
        and(
          eq(searchOutbox.kind, work.kind),
          eq(searchOutbox.sourceId, work.sourceId),
          lte(searchOutbox.id, work.id),
        ),
      )
  }

  private async fail(work: Work, code: string): Promise<void> {
    const attempts = work.attempts + 1
    const delay = Math.min(this.retryMaxMs, this.retryBaseMs * 2 ** (attempts - 1))
    await this.db.transaction(async (tx) => {
      await tx
        .delete(searchOutbox)
        .where(
          and(
            eq(searchOutbox.kind, work.kind),
            eq(searchOutbox.sourceId, work.sourceId),
            lt(searchOutbox.id, work.id),
          ),
        )
      await tx
        .update(searchOutbox)
        .set({ attempts, availableAt: this.now() + delay, lastError: code })
        .where(eq(searchOutbox.id, work.id))
    })
  }
}

function errorCode(error: unknown): string {
  return error instanceof MeilisearchError ? error.code : 'unknown_error'
}
