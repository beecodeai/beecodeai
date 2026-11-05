export interface SearchTextPart {
  text: string
  highlighted: boolean
}

export interface SearchText {
  parts: SearchTextPart[]
}

export interface TaskSearchRequest {
  query: string
  teamIds?: number[]
  createdAtFrom?: number
  createdAtTo?: number
  offset?: number
}

export interface TaskSearchItem {
  task: {
    id: number
    title: string
    teamId: number
    teamName: string
    repoId: number | null
    repoName: string | null
    status: 'open' | 'closed'
    updatedAt: number
  }
  match: SearchText
  /** 命中的文档类型：task=任务标题/描述，event=评论/事件，attachment=Markdown 附件。 */
  matchTarget:
    | { kind: 'task' }
    | { kind: 'event'; eventId: number }
    | { kind: 'attachment'; attachmentId: number }
}

export interface TaskSearchResponse {
  items: TaskSearchItem[]
  nextOffset: number | null
}

export type SearchState = 'normal' | 'degraded' | 'rebuilding' | 'unavailable'
export type SearchRebuildStatus = 'queued' | 'running' | 'succeeded' | 'failed'
export type SearchRebuildPhase = 'bulk' | 'switch'

export interface SearchRebuildProgress {
  completedDocuments: number
  totalDocuments: number
  percentage: number
  /** 当前步骤的用户可读文案；无法识别时为 null。 */
  step: string | null
}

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
  /** bulk 阶段的实时索引进度；否则为 null。 */
  rebuildProgress: SearchRebuildProgress | null
}

export type SearchConfigError = 'invalid' | 'missing'

export type ServerConfigSource = 'database' | 'environment' | 'default'

export interface ServerConfigEntry {
  key: string
  label: string
  kind: 'plain' | 'secret'
  source: ServerConfigSource
  /** 当前生效的真实值（密钥同样回显；界面按 `kind` 默认掩码呈现）。 */
  value: string
  /** 忽略界面设置后的回落值（服务器配置或默认值），用于占位提示。 */
  inheritedValue: string
}

export interface ServerConfigListResponse {
  items: ServerConfigEntry[]
  /** Server 生效的 PUBLIC_URL（OIDC issuer）；Git 配置页展示「服务端公开地址（Gitea 登录用）」。 */
  issuer: string
}

export type ServerConfigUpdateEntry = { key: string; value: string } | { key: string; clear: true }

export type ServerConfigReceipt =
  | { key: string; updatedAt: number }
  | { key: string; cleared: boolean }

export interface ServerConfigUpdateResponse {
  items: ServerConfigReceipt[]
}
