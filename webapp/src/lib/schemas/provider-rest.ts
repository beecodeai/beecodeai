/**
 * Model Provider 类型 — Server REST API 的 Provider 响应
 */

export interface ProviderSummary {
  id: string
  order: number | null
  createdAt: number
  updatedAt: number
}

/** Detail is returned only by explicit get/create/update; env is never present in list. */
export interface ProviderResponse extends ProviderSummary {
  env: Record<string, string>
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
