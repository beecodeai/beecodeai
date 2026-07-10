/**
 * RPC Handlers — Data Source CRUD
 */
import { parseInbound } from '../api-helpers'
import { validateSlug } from '../db/agents'
import {
  createDataSource,
  deleteDataSource,
  getDataSource,
  listDataSources,
  updateDataSource,
} from '../db/data-sources'
import { getDatabase } from '../db/database'
import type { RpcHandler } from '../rpc'
import { RpcError } from '../rpc'
import {
  DataSourceCreateParamsSchema,
  DataSourceDeleteParamsSchema,
  DataSourceGetParamsSchema,
  DataSourceListParamsSchema,
  DataSourceUpdateParamsSchema,
} from '../schemas/wire-inbound/data-source'
import { DataSourceRowSchema } from '../schemas/wire-outbound/data-sources'
import { AckDeletedSchema } from '../schemas/wire-outbound/flags'

export const handleDataSourceList: RpcHandler = async (_ctx, rawParams) => {
  parseInbound('data-source/list', DataSourceListParamsSchema, rawParams)
  return listDataSources(getDatabase()).map((r) => DataSourceRowSchema.parse(r))
}

export const handleDataSourceGet: RpcHandler = async (_ctx, rawParams) => {
  const params = parseInbound('data-source/get', DataSourceGetParamsSchema, rawParams)
  const ds = getDataSource(getDatabase(), params.id)
  if (!ds) {
    throw new RpcError('DataSourceNotFound', 'Data Source 不存在')
  }
  return DataSourceRowSchema.parse(ds)
}

export const handleDataSourceCreate: RpcHandler = async (_ctx, rawParams) => {
  const params = parseInbound('data-source/create', DataSourceCreateParamsSchema, rawParams)

  const slugErr = validateSlug(params.id)
  if (slugErr) {
    throw new RpcError('InvalidParams', slugErr)
  }

  try {
    return DataSourceRowSchema.parse(
      createDataSource(getDatabase(), {
        id: params.id,
        name: params.name,
        description: params.description,
        instructions: params.instructions,
        env_text: params.env_text,
      }),
    )
  } catch (e: unknown) {
    const err = e as { code?: string }
    if (err.code === 'SQLITE_CONSTRAINT_PRIMARYKEY') {
      throw new RpcError('DataSourceExists', `Data Source "${params.id}" 已存在`)
    }
    throw new RpcError('InternalError', e instanceof Error ? e.message : String(e))
  }
}

export const handleDataSourceUpdate: RpcHandler = async (_ctx, rawParams) => {
  const params = parseInbound('data-source/update', DataSourceUpdateParamsSchema, rawParams)

  const cleanUpdates: Record<string, unknown> = {}
  if (params.name !== undefined) cleanUpdates.name = params.name
  if (params.description !== undefined) cleanUpdates.description = params.description
  if (params.instructions !== undefined) cleanUpdates.instructions = params.instructions
  if (params.env_text !== undefined) cleanUpdates.env_text = params.env_text

  if (Object.keys(cleanUpdates).length === 0) {
    throw new RpcError('InvalidParams', '请求体为空')
  }

  const ds = updateDataSource(getDatabase(), params.id, cleanUpdates)
  if (!ds) {
    throw new RpcError('DataSourceNotFound', 'Data Source 不存在')
  }
  return DataSourceRowSchema.parse(ds)
}

export const handleDataSourceDelete: RpcHandler = async (_ctx, rawParams) => {
  const params = parseInbound('data-source/delete', DataSourceDeleteParamsSchema, rawParams)

  const deleted = deleteDataSource(getDatabase(), params.id)
  if (!deleted) {
    throw new RpcError('DataSourceNotFound', 'Data Source 不存在')
  }
  return AckDeletedSchema.parse({ deleted: true })
}
