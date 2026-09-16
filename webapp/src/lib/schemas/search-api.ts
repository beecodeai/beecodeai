export interface SearchTextPart {
  text: string
  highlighted: boolean
}

export interface SearchText {
  parts: SearchTextPart[]
}

export interface TaskSearchRequest {
  query: string
  repoIds?: number[]
  createdAtFrom?: number
  createdAtTo?: number
  offset?: number
}

export interface TaskSearchItem {
  task: {
    id: number
    title: string
    repoId: number
    repoName: string
    status: 'open' | 'closed'
    updatedAt: number
  }
  match: SearchText
}

export interface TaskSearchResponse {
  items: TaskSearchItem[]
  nextOffset: number | null
}

export type SearchState = 'normal' | 'degraded' | 'rebuilding' | 'unavailable'
export type SearchRebuildStatus = 'queued' | 'running' | 'succeeded' | 'failed'
export type SearchRebuildPhase = 'bulk' | 'switch'

export interface SearchRebuildOperation {
  id: number
  status: SearchRebuildStatus
  phase: SearchRebuildPhase | null
  totalTasks: number
  processedTasks: number
  indexedDocuments: number
  createdAt: number
  updatedAt: number
  startedAt: number | null
  finishedAt: number | null
  lastError: string | null
}

export interface SearchStatusResponse {
  state: SearchState
  meilisearch: {
    available: boolean
    version: string | null
    activeIndex: boolean
    documentCount: number
    /** 当前生效的搜索索引名；未配置时为默认 `tasks`。 */
    indexName: string
    /** 非空表示配置有问题（索引名非法 / 缺少地址或密钥）。 */
    configError: SearchConfigError | null
  }
  outbox: {
    pendingDocuments: number
    oldestPendingAt: number | null
    failedDocuments: number
    lastError: string | null
  }
  rebuild: SearchRebuildOperation | null
}

export type SearchConfigError = 'invalid' | 'missing'

export type ServerConfigSource = 'database' | 'environment' | 'default'

export interface ServerConfigEntry {
  key: string
  label: string
  kind: 'plain' | 'secret'
  source: ServerConfigSource
  /** 仅非密钥回读；密钥永远只给 maskedValue。 */
  value?: string
  hasValue: boolean
  maskedValue: string | null
}

export interface ServerConfigListResponse {
  items: ServerConfigEntry[]
}

export type ServerConfigUpdateEntry = { key: string; value: string } | { key: string; clear: true }

export type ServerConfigReceipt =
  | { key: string; updatedAt: number }
  | { key: string; cleared: boolean }

export interface ServerConfigUpdateResponse {
  items: ServerConfigReceipt[]
}
