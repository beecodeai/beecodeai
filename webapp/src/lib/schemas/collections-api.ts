/**
 * Collection 类型 — 清单 RPC API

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
