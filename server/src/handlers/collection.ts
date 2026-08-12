/**
 * RPC Handlers — Collection CRUD
 *
 * Handler 错误约定：
 * - 主动抛 RpcError 表达业务错误（特定错误码 + message）
 * - 其它异常由 app-builder dispatcher 兜底转 InternalError（含日志）
 * - 硬删除
 */

import { parseInbound } from '../api-helpers'
import {
  createCollection,
  deleteCollection,
  getCollection,
  listCollections,
  updateCollection,
} from '../db/collections'
import { getDatabase } from '../db/database'
import type { RpcHandler } from '../rpc'
import { RpcError } from '../rpc'
import {
  CollectionCreateParamsSchema,
  CollectionDeleteParamsSchema,
  CollectionGetParamsSchema,
  CollectionListParamsSchema,
  CollectionUpdateParamsSchema,
} from '../schemas/wire-inbound/collection'
import { CollectionRowSchema } from '../schemas/wire-outbound/collections'
import { AckDeletedSchema } from '../schemas/wire-outbound/flags'

export const handleCollectionList: RpcHandler = async (_ctx, rawParams) => {
  parseInbound('collection/list', CollectionListParamsSchema, rawParams)
  return listCollections(getDatabase()).map((r) => CollectionRowSchema.parse(r))
}

export const handleCollectionGet: RpcHandler = async (_ctx, rawParams) => {
  const params = parseInbound('collection/get', CollectionGetParamsSchema, rawParams)
  const collection = getCollection(getDatabase(), params.id)
  if (!collection) {
    throw new RpcError('CollectionNotFound', 'Collection 不存在')
  }
  return CollectionRowSchema.parse(collection)
}

export const handleCollectionCreate: RpcHandler = async (_ctx, rawParams) => {
  const params = parseInbound('collection/create', CollectionCreateParamsSchema, rawParams)
  return CollectionRowSchema.parse(
    createCollection(getDatabase(), { name: params.name, repo_ids: params.repo_ids }),
  )
}

export const handleCollectionUpdate: RpcHandler = async (_ctx, rawParams) => {
  const params = parseInbound('collection/update', CollectionUpdateParamsSchema, rawParams)

  const cleanUpdates: Record<string, unknown> = {}
  if (params.name !== undefined) cleanUpdates.name = params.name
  if (params.repo_ids !== undefined) cleanUpdates.repo_ids = params.repo_ids
  if (params.order !== undefined) cleanUpdates.order = params.order
  if (Object.keys(cleanUpdates).length === 0) {
    throw new RpcError('InvalidParams', '请求体为空')
  }

  const collection = updateCollection(
    getDatabase(),
    params.id,
    cleanUpdates as Parameters<typeof updateCollection>[2],
  )
  if (!collection) {
    throw new RpcError('CollectionNotFound', 'Collection 不存在')
  }
  return CollectionRowSchema.parse(collection)
}

export const handleCollectionDelete: RpcHandler = async (_ctx, rawParams) => {
  const params = parseInbound('collection/delete', CollectionDeleteParamsSchema, rawParams)

  const deleted = deleteCollection(getDatabase(), params.id)
  if (!deleted) {
    throw new RpcError('CollectionNotFound', 'Collection 不存在')
  }
  return AckDeletedSchema.parse({ deleted: true })
}
