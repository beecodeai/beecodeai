/**
 * Collection 类型 — 清单 REST API
 *
 * Server API 返回 snake_case，前端使用 camelCase。
 */

/** Server API 返回格式 */
export interface CollectionResponse {
  id: number
  name: string
  repoIds: string[]
  order: number
  createdAt: number
  updatedAt: number
}

export interface CreateCollectionParams {
  name: string
  repoIds?: string[]
}

export interface UpdateCollectionParams {
  id: number
  name?: string
  repoIds?: string[]
  order?: number
}
