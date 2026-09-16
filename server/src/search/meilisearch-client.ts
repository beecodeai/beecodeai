import { DEFAULT_INDEX_NAME } from './index-name.js'
import type { SearchDocument } from './search-documents.js'

type ClientOptions = {
  url: string
  apiKey: string
  /** 省略时使用默认索引名（不配置 = 行为不变）。 */
  indexName?: string
  timeoutMs: number
  taskTimeoutMs?: number
}

type TaskResponse = {
  taskUid?: number
  uid?: number
  status?: string
  error?: { code?: string; message?: string }
}

type TasksResponse = { results?: TaskResponse[] }

export type MeilisearchHit = {
  taskId: number
  repoId: number
  kind: 'task' | 'event'
  _formatted: { title?: string; content?: string }
}

export type MeilisearchSearchResult = {
  hits: MeilisearchHit[]
  estimatedTotalHits: number
}

export class MeilisearchError extends Error {
  readonly explicitTaskFailure: boolean
  constructor(
    readonly code: string,
    message: string,
    explicitTaskFailure = false,
  ) {
    super(message)
    this.name = 'MeilisearchError'
    this.explicitTaskFailure = explicitTaskFailure
  }
}

export class MeilisearchClient {
  private readonly baseUrl: string
  private readonly index: string
  constructor(private readonly options: ClientOptions) {
    this.baseUrl = options.url.replace(/\/+$/, '')
    this.index = options.indexName ?? DEFAULT_INDEX_NAME
  }

  /** 活跃索引名（由 `resolveIndexName` 解析后注入），重建与 outbox 均从此读，避免各自硬编码。 */
  get indexName(): string {
    return this.index
  }

  async search(input: {
    query: string
    repoIds?: number[]
    createdAtFrom?: number
    createdAtTo?: number
    offset: number
    highlightStart: string
    highlightEnd: string
  }): Promise<MeilisearchSearchResult> {
    const filters = [
      ...(input.repoIds ? [`repoId IN [${input.repoIds.join(', ')}]`] : []),
      ...(input.createdAtFrom === undefined
        ? []
        : [`createdAt >= ${input.createdAtFrom}`, `createdAt <= ${input.createdAtTo}`]),
    ]
    const body = {
      q: input.query,
      ...(filters.length > 0 ? { filter: filters.join(' AND ') } : {}),
      offset: input.offset,
      limit: 10,
      matchingStrategy: 'all',
      attributesToRetrieve: ['taskId', 'repoId', 'kind'],
      attributesToCrop: ['title:30', 'content:5'],
      attributesToHighlight: ['title', 'content'],
      cropMarker: '…',
      highlightPreTag: input.highlightStart,
      highlightPostTag: input.highlightEnd,
    }
    return this.request<MeilisearchSearchResult>(
      `/indexes/${encodeURIComponent(this.index)}/search`,
      {
        method: 'POST',
        // Fresh connections avoid the keep-alive latency spikes observed with this HTTP/1.1 service.
        headers: { connection: 'close' },
        body: JSON.stringify(body),
      },
    )
  }

  async addDocuments(indexUid: string, documents: SearchDocument[]): Promise<number> {
    if (documents.length === 0) return 0
    const taskUid = await this.enqueueDocuments(indexUid, documents)
    await this.waitTasks([taskUid])
    return taskUid
  }

  async enqueueDocuments(indexUid: string, documents: SearchDocument[]): Promise<number> {
    if (documents.length === 0) return 0
    return this.enqueueTask(`/indexes/${encodeURIComponent(indexUid)}/documents`, {
      method: 'POST',
      body: JSON.stringify(documents),
    })
  }

  async waitTasks(taskUids: number[]): Promise<void> {
    if (taskUids.length === 0) return
    const unique = [...new Set(taskUids)]
    const deadline = Date.now() + (this.options.taskTimeoutMs ?? this.options.timeoutMs)
    while (true) {
      const tasks = await this.request<TasksResponse>(
        `/tasks?uids=${unique.join(',')}&limit=${unique.length}`,
        { method: 'GET' },
      )
      const results = tasks.results ?? []
      const failed = results.find((task) => task.status === 'failed')
      if (failed)
        throw new MeilisearchError(
          failed.error?.code ?? 'task_failed',
          failed.error?.message ?? 'Meilisearch task failed',
          true,
        )
      if (results.length === unique.length && results.every((task) => task.status === 'succeeded'))
        return
      if (Date.now() >= deadline)
        throw new MeilisearchError('task_timeout', 'Meilisearch task timed out')
      await new Promise((resolve) => setTimeout(resolve, 10))
    }
  }

  async createIndex(indexUid: string): Promise<number> {
    return this.runTask('/indexes', {
      method: 'POST',
      body: JSON.stringify({ uid: indexUid, primaryKey: 'id' }),
    })
  }

  async updateSettings(indexUid: string): Promise<number> {
    return this.runTask(`/indexes/${encodeURIComponent(indexUid)}/settings`, {
      method: 'PATCH',
      body: JSON.stringify({
        searchableAttributes: ['title', 'content'],
        filterableAttributes: ['repoId', 'createdAt'],
        distinctAttribute: 'taskId',
        pagination: { maxTotalHits: 5_000 },
        typoTolerance: { disableOnNumbers: true },
      }),
    })
  }

  async swapIndexes(first: string, second: string): Promise<number> {
    return this.runTask('/swap-indexes', {
      method: 'POST',
      body: JSON.stringify([{ indexes: [first, second] }]),
    })
  }

  async deleteIndex(indexUid: string): Promise<number> {
    return this.runTask(`/indexes/${encodeURIComponent(indexUid)}`, { method: 'DELETE' })
  }

  async indexExists(indexUid: string): Promise<boolean> {
    try {
      await this.request(`/indexes/${encodeURIComponent(indexUid)}`, { method: 'GET' })
      return true
    } catch (error) {
      if (error instanceof MeilisearchError && error.code === 'index_not_found') return false
      throw error
    }
  }

  async status(): Promise<{ version: string; documentCount: number; activeIndex: boolean }> {
    const version = await this.request<{ pkgVersion: string }>('/version', { method: 'GET' })
    const activeIndex = await this.indexExists(this.index)
    const stats = activeIndex
      ? await this.request<{ numberOfDocuments: number }>(
          `/indexes/${encodeURIComponent(this.index)}/stats`,
          { method: 'GET' },
        )
      : { numberOfDocuments: 0 }
    return {
      version: version.pkgVersion,
      documentCount: stats.numberOfDocuments,
      activeIndex,
    }
  }

  private async runTask(path: string, init: RequestInit): Promise<number> {
    const taskUid = await this.enqueueTask(path, init)
    await this.waitTasks([taskUid])
    return taskUid
  }

  private async enqueueTask(path: string, init: RequestInit): Promise<number> {
    const queued = await this.request<TaskResponse>(path, init)
    if (!Number.isInteger(queued.taskUid))
      throw new MeilisearchError('invalid_task', 'Missing task UID')
    return queued.taskUid as number
  }

  private async request<T = unknown>(path: string, init: RequestInit): Promise<T> {
    let response: Response
    try {
      response = await fetch(`${this.baseUrl}${path}`, {
        ...init,
        headers: {
          authorization: `Bearer ${this.options.apiKey}`,
          'content-type': 'application/json',
          ...init.headers,
        },
        signal: AbortSignal.timeout(this.options.timeoutMs),
      })
    } catch (error) {
      throw new MeilisearchError(
        error instanceof Error && error.name === 'TimeoutError' ? 'request_timeout' : 'unavailable',
        'Meilisearch request failed',
      )
    }
    const body = (await response.json().catch(() => ({}))) as {
      code?: string
      message?: string
    }
    if (!response.ok)
      throw new MeilisearchError(
        body.code ?? `http_${response.status}`,
        body.message ?? `Meilisearch request failed (${response.status})`,
      )
    return body as T
  }
}
