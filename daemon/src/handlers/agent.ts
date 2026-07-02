/**
 * RPC Handlers — Agent CRUD
 *
 * Handler 错误约定：
 * - 主动抛 RpcError 表达业务错误（特定错误码 + message）
 * - 其它异常由 app-builder dispatcher 兜底转 InternalError（含日志）
 * - 仅 handleAgentCreate 保留 try-catch：把 SQLite 主键冲突转 AgentExists + 失败回滚目录
 */
import { mkdirSync, rmSync } from 'node:fs'
import { beeDir, parseInbound } from '../api-helpers'
import {
  createAgent,
  deleteAgent,
  getAgent,
  listAgents,
  updateAgent,
  validateSlug,
} from '../db/agents'
import { getDatabase } from '../db/database'
import { errorMessage } from '../error-utils'
import type { RpcHandler } from '../rpc'
import { RpcError } from '../rpc'
import {
  AgentCreateParamsSchema,
  AgentDeleteParamsSchema,
  AgentGetParamsSchema,
  AgentListParamsSchema,
  AgentUpdateParamsSchema,
} from '../schemas/wire-inbound/agent'
import { AckDeletedSchema } from '../schemas/wire-outbound/flags'

export const handleAgentList: RpcHandler = async (_ctx, rawParams) => {
  parseInbound('agent/list', AgentListParamsSchema, rawParams)
  return listAgents(getDatabase())
}

export const handleAgentGet: RpcHandler = async (_ctx, rawParams) => {
  const params = parseInbound('agent/get', AgentGetParamsSchema, rawParams)
  const agent = getAgent(getDatabase(), params.id)
  if (!agent) {
    throw new RpcError('AgentNotFound', 'Agent 不存在')
  }
  return agent
}

export const handleAgentCreate: RpcHandler = async (_ctx, rawParams) => {
  const params = parseInbound('agent/create', AgentCreateParamsSchema, rawParams)
  const { id, display_name, provider_id, description, runtime_type, order } = params

  const slugErr = validateSlug(id)
  if (slugErr) {
    throw new RpcError('InvalidParams', slugErr)
  }

  const dir = beeDir(id)
  mkdirSync(dir, { recursive: true })

  try {
    return createAgent(getDatabase(), {
      id,
      display_name,
      provider_id,
      description,
      runtime_type,
      order,
    })
  } catch (e: unknown) {
    try {
      rmSync(dir, { recursive: true, force: true })
    } catch {
      /* best-effort */
    }
    const err = e as { code?: string }
    if (err.code === 'SQLITE_CONSTRAINT_PRIMARYKEY') {
      throw new RpcError('AgentExists', `Agent "${id}" 已存在`)
    }
    throw new RpcError('InternalError', errorMessage(e))
  }
}

export const handleAgentUpdate: RpcHandler = async (_ctx, rawParams) => {
  const params = parseInbound('agent/update', AgentUpdateParamsSchema, rawParams)

  const cleanUpdates: Record<string, unknown> = {}
  if (params.display_name !== undefined) cleanUpdates.display_name = params.display_name
  if (params.provider_id !== undefined) cleanUpdates.provider_id = params.provider_id
  if (params.description !== undefined) cleanUpdates.description = params.description
  if (params.order !== undefined) cleanUpdates.order = params.order
  if (Object.keys(cleanUpdates).length === 0) {
    throw new RpcError('InvalidParams', '请求体为空')
  }

  const agent = updateAgent(
    getDatabase(),
    params.id,
    cleanUpdates as Parameters<typeof updateAgent>[2],
  )
  if (!agent) {
    throw new RpcError('AgentNotFound', 'Agent 不存在')
  }
  return agent
}

export const handleAgentDelete: RpcHandler = async (_ctx, rawParams) => {
  const params = parseInbound('agent/delete', AgentDeleteParamsSchema, rawParams)

  const deleted = deleteAgent(getDatabase(), params.id)
  if (!deleted) {
    throw new RpcError('AgentNotFound', 'Agent 不存在')
  }
  try {
    const dir = beeDir(params.id)
    rmSync(dir, { recursive: true, force: true })
  } catch {
    // best-effort
  }
  return AckDeletedSchema.parse({ deleted: true })
}
