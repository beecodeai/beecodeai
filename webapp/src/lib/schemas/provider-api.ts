/**
 * Model Provider 类型 — Server RPC API 的 Provider 响应
 */

export interface ProviderResponse {
  id: number
  name: string
  env: Record<string, string>
  order: number | null
  createdAt: number
  updatedAt: number
}

export interface CreateProviderParams {
  name: string
  env?: Record<string, string>
  order?: number | null
}

export interface UpdateProviderParams {
  id: number
  name?: string
  env: Record<string, string>
  order?: number | null
}

export interface DeleteProviderParams {
  id: number
}
