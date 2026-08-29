import { asc, count, desc, eq, gt, min, sql } from 'drizzle-orm'
import type { ServerOrm } from '../db/database.js'
import { searchOutbox, searchRebuilds } from '../db/schema.js'
import { MeilisearchClient, type MeilisearchSearchResult } from './meilisearch-client.js'
import type { SearchDocument } from './search-documents.js'
import { runSearchRebuild } from './search-rebuild.js'
import { SearchOutboxWorker } from './search-worker.js'

export type SearchState = 'normal' | 'degraded' | 'rebuilding' | 'unavailable'

export type SearchStatus = {
  state: SearchState
  meilisearch: {
    available: boolean
    version: string | null
    activeIndex: boolean
    documentCount: number
  }
  outbox: {
    pendingDocuments: number
    oldestPendingAt: number | null
    failedDocuments: number
    lastError: string | null
  }
  rebuild: typeof searchRebuilds.$inferSelect | null
}

export interface SearchSystem {
  readonly configured: boolean
  start(): Promise<void>
  stop(): Promise<void>
  search(input: {
    query: string
    repoIds?: number[]
    createdAtFrom?: number
    createdAtTo?: number
    offset: number
    highlightStart: string
    highlightEnd: string
  }): Promise<MeilisearchSearchResult>
  status(): Promise<SearchStatus>
  requestRebuild(): Promise<typeof searchRebuilds.$inferSelect>
  health(): { state: SearchState; pendingDocuments: number; oldestPendingAt: number | null }
}

export interface SearchIndexClient {
  search(input: Parameters<SearchSystem['search']>[0]): Promise<MeilisearchSearchResult>
  addDocuments(indexUid: string, documents: SearchDocument[]): Promise<number>
  enqueueDocuments(indexUid: string, documents: SearchDocument[]): Promise<number>
  waitTasks(taskUids: number[]): Promise<void>
  createIndex(indexUid: string): Promise<number>
  updateSettings(indexUid: string): Promise<number>
  swapIndexes(first: string, second: string): Promise<number>
  deleteIndex(indexUid: string): Promise<number>
  indexExists(indexUid: string): Promise<boolean>
  status(): Promise<{ version: string; documentCount: number; activeIndex: boolean }>
}

export class SearchService implements SearchSystem {
  readonly configured: boolean
  private readonly client: SearchIndexClient | null
  private readonly worker: SearchOutboxWorker | null
  private timer: NodeJS.Timeout | null = null
  private running: Promise<void> | null = null
  private activeIndex = false
  private healthSnapshot: ReturnType<SearchSystem['health']> = {
    state: 'unavailable',
    pendingDocuments: 0,
    oldestPendingAt: null,
  }

  constructor(
    private readonly db: ServerOrm,
    private readonly options: {
      url?: string
      apiKey?: string
      syncIntervalMs: number
      requestTimeoutMs: number
      taskTimeoutMs: number
      client?: SearchIndexClient
      now?: () => number
    },
  ) {
    this.configured = Boolean(options.client || (options.url && options.apiKey))
    this.client =
      options.client ??
      (this.configured
        ? new MeilisearchClient({
            url: options.url as string,
            apiKey: options.apiKey as string,
            timeoutMs: options.requestTimeoutMs,
            taskTimeoutMs: options.taskTimeoutMs,
          })
        : null)
    this.worker = this.client ? new SearchOutboxWorker(db, this.client) : null
  }

  async start(): Promise<void> {
    if (!this.client || this.timer) return
    await this.db
      .update(searchRebuilds)
      .set({
        status: 'failed',
        finishedAt: this.now(),
        updatedAt: this.now(),
        lastError: 'server_restarted',
      })
      .where(eq(searchRebuilds.status, 'running'))
    try {
      this.activeIndex = await this.client.indexExists('tasks')
    } catch {
      this.activeIndex = false
    }
    await this.refreshHealth()
    this.timer = setInterval(() => this.tick(), this.options.syncIntervalMs)
    this.timer.unref()
    this.tick()
  }

  async stop(): Promise<void> {
    if (this.timer) clearInterval(this.timer)
    this.timer = null
    await this.running
  }

  async search(input: Parameters<SearchSystem['search']>[0]): Promise<MeilisearchSearchResult> {
    if (!this.client || !this.activeIndex) throw new Error('SearchUnavailable')
    return this.client.search(input)
  }

  async status(): Promise<SearchStatus> {
    const outbox = await this.outboxStatus()
    const [rebuild] = await this.db
      .select()
      .from(searchRebuilds)
      .orderBy(desc(searchRebuilds.id))
      .limit(1)
    if (!this.client)
      return {
        state: 'unavailable',
        meilisearch: { available: false, version: null, activeIndex: false, documentCount: 0 },
        outbox,
        rebuild: rebuild ?? null,
      }
    try {
      const meilisearch = await this.client.status()
      this.activeIndex = meilisearch.activeIndex
      const rebuilding = rebuild?.status === 'queued' || rebuild?.status === 'running'
      const delayed = this.isDelayed(outbox.oldestPendingAt)
      return {
        state: !meilisearch.activeIndex
          ? 'unavailable'
          : rebuilding
            ? 'rebuilding'
            : outbox.failedDocuments > 0 || delayed
              ? 'degraded'
              : 'normal',
        meilisearch: { available: true, ...meilisearch },
        outbox,
        rebuild: rebuild ?? null,
      }
    } catch {
      return {
        state: 'unavailable',
        meilisearch: { available: false, version: null, activeIndex: false, documentCount: 0 },
        outbox,
        rebuild: rebuild ?? null,
      }
    }
  }

  async requestRebuild(): Promise<typeof searchRebuilds.$inferSelect> {
    if (!this.client) throw new Error('SearchUnavailable')
    const at = this.now()
    try {
      const [created] = await this.db
        .insert(searchRebuilds)
        .values({ status: 'queued', createdAt: at, updatedAt: at })
        .returning()
      if (!created) throw new Error('Search rebuild insert returned no row')
      if (this.timer) this.tick()
      return created
    } catch (error) {
      if (!isUniqueViolation(error)) throw error
      const [active] = await this.db
        .select()
        .from(searchRebuilds)
        .where(sql`${searchRebuilds.status} IN ('queued', 'running')`)
        .orderBy(asc(searchRebuilds.id))
        .limit(1)
      if (!active) throw error
      return active
    }
  }

  async processOnce(): Promise<void> {
    if (!this.client) return
    const [rebuild] = await this.db
      .select()
      .from(searchRebuilds)
      .where(eq(searchRebuilds.status, 'queued'))
      .orderBy(asc(searchRebuilds.id))
      .limit(1)
    if (rebuild) {
      await runSearchRebuild(this.db, this.client, rebuild, () => this.now())
      const [finished] = await this.db
        .select({ status: searchRebuilds.status })
        .from(searchRebuilds)
        .where(eq(searchRebuilds.id, rebuild.id))
        .limit(1)
      if (finished?.status === 'succeeded') this.activeIndex = true
      await this.refreshHealth()
      return
    }
    if (this.activeIndex) await this.worker?.processOnce()
    await this.refreshHealth()
  }

  health() {
    return this.healthSnapshot
  }

  private tick(): void {
    if (this.running || !this.client) return
    this.running = this.processOnce()
      .catch(() => this.refreshHealth('unavailable'))
      .finally(() => {
        this.running = null
      })
  }

  private async refreshHealth(forcedState?: SearchState): Promise<void> {
    const outbox = await this.outboxStatus()
    const [activeRebuild] = await this.db
      .select({ id: searchRebuilds.id })
      .from(searchRebuilds)
      .where(sql`${searchRebuilds.status} IN ('queued', 'running')`)
      .limit(1)
    this.healthSnapshot = {
      state:
        forcedState ??
        (this.activeIndex
          ? activeRebuild
            ? 'rebuilding'
            : outbox.failedDocuments || this.isDelayed(outbox.oldestPendingAt)
              ? 'degraded'
              : 'normal'
          : 'unavailable'),
      pendingDocuments: outbox.pendingDocuments,
      oldestPendingAt: outbox.oldestPendingAt,
    }
  }

  private async outboxStatus(): Promise<SearchStatus['outbox']> {
    const [summary] = await this.db
      .select({
        pendingDocuments: sql<number>`count(DISTINCT (${searchOutbox.kind}, ${searchOutbox.sourceId}))::integer`,
        oldestPendingAt: min(searchOutbox.createdAt),
      })
      .from(searchOutbox)
    const [failed] = await this.db
      .select({ count: count() })
      .from(searchOutbox)
      .where(gt(searchOutbox.attempts, 0))
    const [lastFailure] = await this.db
      .select({ lastError: searchOutbox.lastError })
      .from(searchOutbox)
      .where(gt(searchOutbox.attempts, 0))
      .orderBy(desc(searchOutbox.id))
      .limit(1)
    return {
      pendingDocuments: summary?.pendingDocuments ?? 0,
      oldestPendingAt: summary?.oldestPendingAt ?? null,
      failedDocuments: failed?.count ?? 0,
      lastError: lastFailure?.lastError ?? null,
    }
  }

  private now(): number {
    return this.options.now?.() ?? Date.now()
  }

  private isDelayed(oldestPendingAt: number | null): boolean {
    return (
      oldestPendingAt !== null &&
      this.now() - oldestPendingAt > Math.max(30_000, this.options.syncIntervalMs * 20)
    )
  }
}

function isUniqueViolation(error: unknown): boolean {
  let current = error
  while (current && typeof current === 'object') {
    if ('code' in current && current.code === '23505') return true
    current = 'cause' in current ? current.cause : null
  }
  return false
}
