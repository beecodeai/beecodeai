/**
 * Model Provider 类型 — daemon REST API 的 Provider 响应
 */

export interface ProviderResponse {
  id: string
  env: Record<string, string>
  order: number | null
  created_at: number
  updated_at: number
}

export interface CreateProviderParams {
  id: string
  env?: Record<string, string>
  order?: number | null
}

export interface UpdateProviderParams {
  id: string
  env: Record<string, string>
  order?: number | null
}

export interface DeleteProviderParams {
  id: string
}

export interface SyncProvidersResult {
  synced: number
  updated: number
  total: number
}
