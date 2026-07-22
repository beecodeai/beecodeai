/**
 * RPC Handlers — Model Provider CRUD + sync from ccc.json
 *
 * Handler 错误约定：
 * - 主动抛 RpcError 表达业务错误（特定错误码 + message）
 * - 其它异常由 app-builder dispatcher 兜底转 InternalError（含日志）
 * - handleProviderCreate 保留 try-catch：把 SQLite 主键冲突转 ProviderExists
 */
import { readFile } from 'node:fs/promises'
import * as os from 'node:os'
import * as path from 'node:path'
import { parseInbound } from '../api-helpers'
import { getDatabase } from '../db/database'
import {
  createModelProvider,
  deleteModelProvider,
  getModelProvider,
  listModelProviders,
  updateModelProvider,
  upsertModelProvider,
} from '../db/model-providers'
import type { RpcHandler } from '../rpc'
import { RpcError } from '../rpc'
import {
  ProviderCreateParamsSchema,
  ProviderDeleteParamsSchema,
  ProviderGetParamsSchema,
  ProviderListParamsSchema,
  ProviderSelfTestParamsSchema,
  ProviderSyncParamsSchema,
  ProviderUpdateParamsSchema,
} from '../schemas/wire-inbound/model-provider'
import { AckDeletedSchema } from '../schemas/wire-outbound/flags'
import { selfTestModelProvider } from '../services/model-provider-self-test'

const CCC_PATH_ENV = 'BEECODEAI_CCC_JSON_PATH'

function getCccPath(): string {
  if (process.env[CCC_PATH_ENV]) {
    return process.env[CCC_PATH_ENV]
  }
  return path.join(os.homedir(), '.claude', 'ccc.json')
}

interface CccJson {
  providers?: Record<string, { env: Record<string, string> }>
}

// ---------------------------------------------------------------------------
// list
// ---------------------------------------------------------------------------
export const handleModelProviderList: RpcHandler = async (_ctx, rawParams) => {
  parseInbound('model-provider/list', ProviderListParamsSchema, rawParams)
  return listModelProviders(getDatabase())
}

// ---------------------------------------------------------------------------
// get
// ---------------------------------------------------------------------------
export const handleModelProviderGet: RpcHandler = async (_ctx, rawParams) => {
  const params = parseInbound('model-provider/get', ProviderGetParamsSchema, rawParams)
  const provider = getModelProvider(getDatabase(), params.id)
  if (!provider) {
    throw new RpcError('ProviderNotFound', 'Provider 不存在')
  }
  return provider
}

// ---------------------------------------------------------------------------
// create
// ---------------------------------------------------------------------------
export const handleModelProviderCreate: RpcHandler = async (_ctx, rawParams) => {
  const params = parseInbound('model-provider/create', ProviderCreateParamsSchema, rawParams)
  try {
    return createModelProvider(getDatabase(), params.id, params.env ?? {}, params.order)
  } catch (e: unknown) {
    const err = e as { code?: string }
    if (err.code === 'SQLITE_CONSTRAINT_PRIMARYKEY') {
      throw new RpcError('ProviderExists', `Provider "${params.id}" 已存在`)
    }
    throw e
  }
}

// ---------------------------------------------------------------------------
// update
// ---------------------------------------------------------------------------
export const handleModelProviderUpdate: RpcHandler = async (_ctx, rawParams) => {
  const params = parseInbound('model-provider/update', ProviderUpdateParamsSchema, rawParams)
  const provider = updateModelProvider(getDatabase(), params.id, params.env, params.order)
  if (!provider) {
    throw new RpcError('ProviderNotFound', 'Provider 不存在')
  }
  return provider
}

// ---------------------------------------------------------------------------
// delete
// ---------------------------------------------------------------------------
export const handleModelProviderDelete: RpcHandler = async (_ctx, rawParams) => {
  const params = parseInbound('model-provider/delete', ProviderDeleteParamsSchema, rawParams)
  const deleted = deleteModelProvider(getDatabase(), params.id)
  if (!deleted) {
    throw new RpcError('ProviderNotFound', 'Provider 不存在')
  }
  return AckDeletedSchema.parse({ deleted: true })
}

// ---------------------------------------------------------------------------
// sync
// ---------------------------------------------------------------------------
export const handleModelProviderSync: RpcHandler = async (_ctx, rawParams) => {
  parseInbound('model-provider/sync', ProviderSyncParamsSchema, rawParams)

  let raw: string
  try {
    raw = await readFile(getCccPath(), 'utf-8')
  } catch {
    throw new RpcError('ConfigNotFound', `ccc.json 不存在或无法读取: ${getCccPath()}`)
  }

  let data: CccJson
  try {
    data = JSON.parse(raw)
  } catch {
    throw new RpcError('ConfigInvalid', `ccc.json 格式无效: ${getCccPath()}`)
  }

  const db = getDatabase()
  const providers = data.providers ?? {}
  let synced = 0
  let updated = 0

  for (const [id, provider] of Object.entries(providers)) {
    const env = provider.env ?? {}
    const existing = getModelProvider(db, id)
    upsertModelProvider(db, id, env)
    if (existing) {
      updated++
    } else {
      synced++
    }
  }

  return { synced, updated, total: synced + updated }
}

// ---------------------------------------------------------------------------
// selfTest
// ---------------------------------------------------------------------------
export const handleModelProviderSelfTest: RpcHandler = async (_ctx, rawParams) => {
  const params = parseInbound('model-provider/selfTest', ProviderSelfTestParamsSchema, rawParams)
  return selfTestModelProvider(params.env)
}
