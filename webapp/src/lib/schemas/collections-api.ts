/**
 * Collection 类型 — 清单 RPC API

 */

/** Server API 返回格式 */
export interface CollectionResponse {
  id: number
  name: string
  repoIds: number[]
  order: number
  createdAt: number
  updatedAt: number
}

export interface CreateCollectionParams {
  name: string
  repoIds?: number[]
}

export interface UpdateCollectionParams {
  id: number
  name?: string
  repoIds?: number[]
  order?: number
}
