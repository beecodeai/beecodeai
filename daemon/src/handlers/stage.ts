/**
 * RPC Handlers — Stage CRUD
 *
 * Handler 错误约定：
 * - 主动抛 RpcError 表达业务错误（特定错误码 + message）
 * - 其它异常由 app-builder dispatcher 兜底转 InternalError（含日志）
 * - 仅 handleStageCreate 保留 try-catch：把 SQLite 主键冲突转 StageExists
 *
 * Stage 是流程节点，替代 labels。slug 作主键，同时作显示名。
 * mentioned_agent_ids 由后端从 auto_comment 中自动提取（mention:// 协议链接）。
 */
import { parseInbound } from '../api-helpers'
import { getDatabase } from '../db/database'
import { createStage, deleteStage, getStage, listStages, updateStage } from '../db/stages'
import { errorMessage } from '../error-utils'
import type { RpcHandler } from '../rpc'
import { RpcError } from '../rpc'
import {
  StageCreateParamsSchema,
  StageDeleteParamsSchema,
  StageGetParamsSchema,
  StageListParamsSchema,
  StageUpdateParamsSchema,
} from '../schemas/wire-inbound/stage'
import { AckDeletedSchema } from '../schemas/wire-outbound/flags'
import { StageRowSchema } from '../schemas/wire-outbound/stages'
import { extractMentionedAgentIds } from '../utils/markdown-mentions'

export const handleStageList: RpcHandler = async (_ctx, rawParams) => {
  parseInbound('stage/list', StageListParamsSchema, rawParams)
  return listStages(getDatabase()).map((r) => StageRowSchema.parse(r))
}

export const handleStageGet: RpcHandler = async (_ctx, rawParams) => {
  const params = parseInbound('stage/get', StageGetParamsSchema, rawParams)
  const stage = getStage(getDatabase(), params.id)
  if (!stage) {
    throw new RpcError('StageNotFound', 'Stage 不存在')
  }
  return StageRowSchema.parse(stage)
}

export const handleStageCreate: RpcHandler = async (_ctx, rawParams) => {
  const params = parseInbound('stage/create', StageCreateParamsSchema, rawParams)

  // 从 auto_comment 中自动提取 mentioned_agent_ids（extractMentionedAgentIds 自动排除 @boss 等不可分配的 agent）
  const mentioned_agent_ids = params.auto_comment
    ? extractMentionedAgentIds(params.auto_comment)
    : []

  try {
    const stage = createStage(getDatabase(), {
      id: params.id,
      auto_comment: params.auto_comment ?? null,
      mentioned_agent_ids,
      boss_only: params.boss_only ?? false,
    })
    return StageRowSchema.parse(stage)
  } catch (e: unknown) {
    const err = e as { code?: string }
    if (err.code === 'SQLITE_CONSTRAINT_PRIMARYKEY') {
      throw new RpcError('StageExists', `Stage "${params.id}" 已存在`)
    }
    throw new RpcError('InternalError', errorMessage(e))
  }
}

export const handleStageUpdate: RpcHandler = async (_ctx, rawParams) => {
  const params = parseInbound('stage/update', StageUpdateParamsSchema, rawParams)

  const cleanUpdates: {
    auto_comment?: string | null
    mentioned_agent_ids?: string[]
    boss_only?: boolean
  } = {}
  if (params.auto_comment !== undefined) {
    cleanUpdates.auto_comment = params.auto_comment
    // 从 auto_comment 中自动提取 mentioned_agent_ids（extractMentionedAgentIds 自动排除 @boss 等不可分配的 agent）
    cleanUpdates.mentioned_agent_ids = params.auto_comment
      ? extractMentionedAgentIds(params.auto_comment)
      : []
  }
  if (params.boss_only !== undefined) {
    cleanUpdates.boss_only = params.boss_only
  }
  if (Object.keys(cleanUpdates).length === 0) {
    throw new RpcError('InvalidParams', '请求体为空')
  }

  const stage = updateStage(getDatabase(), params.id, cleanUpdates)
  if (!stage) {
    throw new RpcError('StageNotFound', 'Stage 不存在')
  }
  return StageRowSchema.parse(stage)
}

export const handleStageDelete: RpcHandler = async (_ctx, rawParams) => {
  const params = parseInbound('stage/delete', StageDeleteParamsSchema, rawParams)
  const deleted = deleteStage(getDatabase(), params.id)
  if (!deleted) {
    throw new RpcError('StageNotFound', 'Stage 不存在')
  }
  return AckDeletedSchema.parse({ deleted: true })
}
