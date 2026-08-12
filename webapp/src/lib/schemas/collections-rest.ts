/**
 * Collection 类型 — 清单 REST API
 *
 * Server API 返回 snake_case，前端使用 camelCase。
 */

/** Server API 返回格式 */
export interface CollectionResponse {
  id: number
  name: string
  repo_ids: string[]
  order: number
  created_at: number
  updated_at: number
}

export interface CreateCollectionParams {
  name: string
  repo_ids?: string[]
}

export interface UpdateCollectionParams {
  id: number
  name?: string
  repo_ids?: string[]
  order?: number
}
