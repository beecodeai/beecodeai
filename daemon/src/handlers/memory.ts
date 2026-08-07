import { parseInbound } from '../api-helpers'
import { getDatabase } from '../db/database'
import type { RpcHandler } from '../rpc'
import {
  MemoryAddParamsSchema,
  MemoryEditParamsSchema,
  MemoryForgetParamsSchema,
  MemoryListParamsSchema,
  MemoryPurgeParamsSchema,
  MemoryReinforceParamsSchema,
  MemoryRestoreParamsSchema,
} from '../schemas/wire-inbound/memory'
import {
  AgentMemoryMutationStateSchema,
  AgentMemoryStateSchema,
} from '../schemas/wire-outbound/memories'
import {
  type AgentMemoryActor,
  addAgentMemories,
  editAgentMemory,
  forgetAgentMemories,
  listAgentMemoryState,
  purgeAgentMemories,
  reinforceAgentMemories,
  restoreAgentMemories,
} from '../services/agent-memory'

function actor(params: {
  author_type: 'human' | 'agent'
  author_id?: string | null
  author_task_id?: string | null
}): AgentMemoryActor {
  return {
    author_type: params.author_type,
    author_id: params.author_id ?? null,
    author_task_id: params.author_task_id ?? null,
  }
}

export const handleMemoryList: RpcHandler = async (_ctx, rawParams) => {
  const params = parseInbound('memory/list', MemoryListParamsSchema, rawParams)
  return AgentMemoryStateSchema.parse(
    listAgentMemoryState(getDatabase(), params.agent_id, {
      includeForgotten: params.include_forgotten,
    }),
  )
}

export const handleMemoryAdd: RpcHandler = async (_ctx, rawParams) => {
  const params = parseInbound('memory/add', MemoryAddParamsSchema, rawParams)
  return AgentMemoryMutationStateSchema.parse(
    addAgentMemories(getDatabase(), {
      agentId: params.agent_id,
      actor: actor(params),
      contents: params.contents,
      includeForgotten: params.include_forgotten,
    }),
  )
}

export const handleMemoryReinforce: RpcHandler = async (_ctx, rawParams) => {
  const params = parseInbound('memory/reinforce', MemoryReinforceParamsSchema, rawParams)
  return AgentMemoryMutationStateSchema.parse(
    reinforceAgentMemories(getDatabase(), {
      agentId: params.agent_id,
      actor: actor(params),
      ids: params.ids,
      includeForgotten: params.include_forgotten,
    }),
  )
}

export const handleMemoryEdit: RpcHandler = async (_ctx, rawParams) => {
  const params = parseInbound('memory/edit', MemoryEditParamsSchema, rawParams)
  return AgentMemoryMutationStateSchema.parse(
    editAgentMemory(getDatabase(), {
      agentId: params.agent_id,
      actor: actor(params),
      id: params.id,
      content: params.content,
      includeForgotten: params.include_forgotten,
    }),
  )
}

export const handleMemoryForget: RpcHandler = async (_ctx, rawParams) => {
  const params = parseInbound('memory/forget', MemoryForgetParamsSchema, rawParams)
  return AgentMemoryMutationStateSchema.parse(
    forgetAgentMemories(getDatabase(), {
      agentId: params.agent_id,
      actor: actor(params),
      ids: params.ids,
      includeForgotten: params.include_forgotten,
    }),
  )
}

export const handleMemoryRestore: RpcHandler = async (_ctx, rawParams) => {
  const params = parseInbound('memory/restore', MemoryRestoreParamsSchema, rawParams)
  return AgentMemoryMutationStateSchema.parse(
    restoreAgentMemories(getDatabase(), {
      agentId: params.agent_id,
      actor: actor(params),
      ids: params.ids,
      includeForgotten: params.include_forgotten,
    }),
  )
}

export const handleMemoryPurge: RpcHandler = async (_ctx, rawParams) => {
  const params = parseInbound('memory/purge', MemoryPurgeParamsSchema, rawParams)
  return AgentMemoryMutationStateSchema.parse(
    purgeAgentMemories(getDatabase(), {
      agentId: params.agent_id,
      actor: actor(params),
      ids: params.ids,
      includeForgotten: params.include_forgotten,
    }),
  )
}
