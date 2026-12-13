import { DEFAULT_INDEX_NAME } from './index-name.js'
import type { SearchDocument } from './search-documents.js'

/** 等待异步索引任务时的轮询间隔：1 秒足够及时，避免对正在索引的 Meilisearch 造成密集请求。 */
const TASK_POLL_INTERVAL_MS = 1_000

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
  type?: string
  batchUid?: number
  details?: { receivedDocuments?: number; indexedDocuments?: number | null }
  error?: { code?: string; message?: string }
}

type TasksResponse = { results?: TaskResponse[]; next?: number | null }

type BatchProgress = {
  steps?: Array<{ currentStep?: string; finished?: number; total?: number }>
  percentage?: number
}

type BatchResponse = {
  progress?: BatchProgress | null
  details?: { receivedDocuments?: number; indexedDocuments?: number | null }
}

/** 把 Meilisearch 的英文内部步骤名翻成用户看得懂的短语；识别不了就不显示。 */
function bulkStepLabel(progress: BatchProgress | null | undefined): string | null {
  const steps = [...(progress?.steps ?? [])].reverse()
  const currentStep = steps.find((step) => (step.total ?? 0) > 0)?.currentStep
  if (!currentStep) return null
  if (currentStep.includes('extracting')) return '解析内容'
  if (currentStep.includes('document')) return '写入文档'
  if (currentStep.includes('finalizing')) return '收尾'
  if (currentStep.includes('processing')) return '准备索引'
  return null
}

export type MeilisearchHit = {
  /** 索引主键：task_<id> / event_<id> / attachment_<id>，用于解析命中落点。 */
  id: string
  taskId: number
  teamId: number
  repoId: number
  _formatted: { title?: string; content?: string }
}

export type MeilisearchSearchResult = {
  hits: MeilisearchHit[]
  estimatedTotalHits: number
}

/** bulk 重建期间的实时索引进度；索引无已提交文档或读取不到时为 null。 */
export type MeilisearchBulkProgress = {
  completedDocuments: number
  totalDocuments: number
  percentage: number
  /** 当前步骤的用户可读文案；无法识别时为 null。 */
  step: string | null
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
    teamIds?: number[]
    repoIds?: number[]
    createdAtFrom?: number
    createdAtTo?: number
    offset: number
    highlightStart: string
    highlightEnd: string
  }): Promise<MeilisearchSearchResult> {
    const filters = [
      ...(input.teamIds ? [`teamId IN [${input.teamIds.join(', ')}]`] : []),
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
      // 同分（相关度相同）时按内容创建时间倒序，最近有内容的任务在前。
      sort: ['createdAt:desc'],
      attributesToRetrieve: ['id', 'taskId', 'teamId', 'repoId'],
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

  /**
   * 等待一组异步索引任务全部成功。
   *
   * `taskTimeoutMs` 是**本次调用等待的总时长上限**（deadline 在调用开始时起算、不随轮询重置），
   * 与单次 HTTP 请求的 `timeoutMs` 无关。全量重建逐批调用本方法，每次调用各自计算上限。
   * 轮询按 `TASK_POLL_INTERVAL_MS`（1 秒）间隔进行。
   */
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
      await new Promise((resolve) => setTimeout(resolve, TASK_POLL_INTERVAL_MS))
    }
  }

  /**
   * 读取某个索引的 bulk 索引进度。
   *
   * Meilisearch 的 `/tasks` 不返回处理中进度（处理中 `indexedDocuments` 恒为 null），但**每个已提交
   * 任务的 `details.receivedDocuments` 在 enqueue 时就有值**，所以用全部任务的已接收文档数作分母，
   * 避免批次尚未成形时按批次求和导致"先冲到 100% 再回落"。
   * 分子 = 已完成任务的 `indexedDocuments` + 处理中批次 `progress.percentage` 摊到该批任务文档数。
   */
  async bulkProgress(indexUid: string): Promise<MeilisearchBulkProgress | null> {
    const tasks = await this.allTasks(indexUid)
    let totalDocuments = 0
    let completedDocuments = 0
    let hasUnfinished = false
    const processingBatches = new Map<number, number>()
    for (const task of tasks) {
      const received = task.details?.receivedDocuments
      if (typeof received !== 'number' || received <= 0) continue
      totalDocuments += received
      if (task.status === 'succeeded') {
        completedDocuments += task.details?.indexedDocuments ?? received
      } else if (task.status === 'processing' && typeof task.batchUid === 'number') {
        hasUnfinished = true
        processingBatches.set(task.batchUid, (processingBatches.get(task.batchUid) ?? 0) + received)
      } else {
        hasUnfinished = true
      }
    }
    if (totalDocuments === 0) return null
    let step: string | null = null
    for (const [batchUid, received] of processingBatches) {
      const batch = await this.request<BatchResponse>(`/batches/${batchUid}`, { method: 'GET' })
      const percentage = batch.progress?.percentage
      if (typeof percentage === 'number') completedDocuments += (received * percentage) / 100
      step ??= bulkStepLabel(batch.progress)
    }
    const completed = Math.min(totalDocuments, Math.round(completedDocuments))
    return {
      completedDocuments: completed,
      totalDocuments,
      // 还有任务未完成时封顶 99%，避免出现"100% 却还没结束"。
      percentage: hasUnfinished
        ? Math.min(99, Math.round((completed / totalDocuments) * 100))
        : Math.min(100, Math.round((completed / totalDocuments) * 100)),
      step,
    }
  }

  /** 按 uid 分页读取某索引的全部任务（每页 1000，最多 20 页）。 */
  private async allTasks(indexUid: string): Promise<TaskResponse[]> {
    const all: TaskResponse[] = []
    let from: number | null = null
    for (let page = 0; page < 20; page += 1) {
      const query = new URLSearchParams({ indexUids: indexUid, limit: '1000' })
      if (from !== null) query.set('from', String(from))
      const tasks = await this.request<TasksResponse>(`/tasks?${query.toString()}`, {
        method: 'GET',
      })
      const results = tasks.results ?? []
      all.push(...results)
      if (tasks.next === null || tasks.next === undefined || results.length === 0) break
      from = tasks.next
    }
    return all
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
        // taskId 放最前：输入数字任务 ID 时，ID 命中的任务排在标题/正文命中的前面。
        searchableAttributes: ['taskId', 'title', 'content'],
        filterableAttributes: ['teamId', 'repoId', 'createdAt'],
        // 同分时按内容创建时间倒序（见 search() 的 sort）。
        sortableAttributes: ['createdAt'],
        distinctAttribute: 'taskId',
        pagination: { maxTotalHits: 5_000 },
        typoTolerance: { disableOnNumbers: true },
      }),
    })
  }

  /** 取一条文档用于探测索引结构；索引为空返回 null，读取失败向上抛（不静默当空）。 */
  async sampleDocument(): Promise<Record<string, unknown> | null> {
    const result = await this.request<{ results?: Array<Record<string, unknown>> }>(
      `/indexes/${encodeURIComponent(this.index)}/documents?limit=1`,
      { method: 'GET' },
    )
    return result.results?.[0] ?? null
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
