/**
 * Subagent handlers — list / getMessages
 *
 * 入参整 schema 校验：parseInbound() → InvalidParams。
 * 出参 envelope 形状校验（与 session/getMessages 镜像对称）。
 */

import { getSubagentMessages, listSubagents } from '@anthropic-ai/claude-agent-sdk'
import { parseInbound } from '../api-helpers'
import type { RpcHandler } from '../rpc'
import {
  GetSubagentMessagesParamsSchema,
  ListSubagentsParamsSchema,
} from '../schemas/wire-inbound/subagent'
import { SubagentMessagesEnvelopeSchema } from '../schemas/wire-outbound/sessions'

export const handleListSubagents: RpcHandler = async (_ctx, rawParams) => {
  const params = parseInbound('subagent/list', ListSubagentsParamsSchema, rawParams)
  return listSubagents(params.sessionId, { dir: params.dir })
}

export const handleGetSubagentMessages: RpcHandler = async (_ctx, rawParams) => {
  const params = parseInbound('subagent/getMessages', GetSubagentMessagesParamsSchema, rawParams)
  const messages = await getSubagentMessages(params.sessionId, params.agentId, {
    dir: params.dir,
    limit: params.limit,
    offset: params.offset,
  })
  return SubagentMessagesEnvelopeSchema.parse({ messages })
}
