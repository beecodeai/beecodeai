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
  }
  outbox: {
    pendingDocuments: number
    oldestPendingAt: number | null
    failedDocuments: number
    lastError: string | null
  }
  rebuild: SearchRebuildOperation | null
}
