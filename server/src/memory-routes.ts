import { z } from 'zod'
import { parse, type Register, sql } from './business-shared.js'
import type { RpcHandler } from './rpc.js'
import {
  type AgentMemoryActor,
  type AgentMemoryMutationState,
  type AgentMemoryState,
  type AgentMemoryView,
  addAgentMemories,
  editAgentMemory,
  forgetAgentMemories,
  listAgentMemoryState,
  purgeAgentMemories,
  reinforceAgentMemories,
  restoreAgentMemories,
} from './services/agent-memory.js'

const memoryId = z.number().int().positive()
const memoryContent = z.string().refine((value) => value.trim().length > 0, {
  message: 'Memory 内容不能为空',
})
const projectionShape = { agentId: z.string().min(1), includeForgotten: z.boolean().optional() }
const actorShape = {
  authorType: z.enum(['human', 'agent']),
  authorId: z.string().nullable().optional(),
  authorTaskId: z.number().int().positive().nullable().optional(),
}

function actor(value: {
  authorType: 'human' | 'agent'
  authorId?: string | null | undefined
  authorTaskId?: number | null | undefined
}): AgentMemoryActor {
  return {
    author_type: value.authorType,
    author_id: value.authorId ?? null,
    author_task_id: value.authorTaskId ?? null,
  }
}

function item(memory: AgentMemoryView) {
  return {
    id: memory.id,
    agentId: memory.agent_id,
    content: memory.content,
    maintainedBy: memory.maintained_by,
    createdTaskId: memory.created_task_id,
    lastUsedTaskId: memory.last_used_task_id,
    lastActivatedAt: memory.last_activated_at,
    createdAt: memory.created_at,
    updatedAt: memory.updated_at,
    deletedAt: memory.deleted_at,
    status: memory.status,
    rank: memory.rank,
    contentChars: memory.content_chars,
  }
}

function state(value: AgentMemoryState) {
  return {
    effectiveContext: {
      capacityChars: value.effective_context.capacity_chars,
      usedChars: value.effective_context.used_chars,
    },
    items: value.memories.map(item),
  }
}

function mutation(value: AgentMemoryMutationState) {
  return { affectedMemoryIds: value.affected_memory_ids, ...state(value) }
}

function includeForgotten(value: boolean | undefined) {
  return value === undefined ? {} : { includeForgotten: value }
}

const memoryList: RpcHandler = async (ctx, raw) => {
  const p = parse(z.object(projectionShape).strict(), raw)
  return state(listAgentMemoryState(sql(ctx), p.agentId, includeForgotten(p.includeForgotten)))
}

const memoryAdd: RpcHandler = async (ctx, raw) => {
  const p = parse(
    z
      .object({ ...projectionShape, ...actorShape, contents: z.array(memoryContent).min(1) })
      .strict(),
    raw,
  )
  return mutation(
    addAgentMemories(sql(ctx), {
      agentId: p.agentId,
      actor: actor(p),
      contents: p.contents,
      ...includeForgotten(p.includeForgotten),
    }),
  )
}

const memoryReinforce: RpcHandler = async (ctx, raw) => {
  const p = parse(
    z.object({ ...projectionShape, ...actorShape, ids: z.array(memoryId).min(1) }).strict(),
    raw,
  )
  return mutation(
    reinforceAgentMemories(sql(ctx), {
      agentId: p.agentId,
      actor: actor(p),
      ids: p.ids,
      ...includeForgotten(p.includeForgotten),
    }),
  )
}

const memoryEdit: RpcHandler = async (ctx, raw) => {
  const p = parse(
    z.object({ ...projectionShape, ...actorShape, id: memoryId, content: memoryContent }).strict(),
    raw,
  )
  return mutation(
    editAgentMemory(sql(ctx), {
      agentId: p.agentId,
      actor: actor(p),
      id: p.id,
      content: p.content,
      ...includeForgotten(p.includeForgotten),
    }),
  )
}

function batchHandler(
  operation: (
    db: ReturnType<typeof sql>,
    input: {
      agentId: string
      actor: AgentMemoryActor
      ids: number[]
      includeForgotten?: boolean
    },
  ) => AgentMemoryMutationState,
): RpcHandler {
  return async (ctx, raw) => {
    const p = parse(
      z.object({ ...projectionShape, ...actorShape, ids: z.array(memoryId).min(1) }).strict(),
      raw,
    )
    return mutation(
      operation(sql(ctx), {
        agentId: p.agentId,
        actor: actor(p),
        ids: p.ids,
        ...includeForgotten(p.includeForgotten),
      }),
    )
  }
}

export function registerMemoryRoutes(register: Register) {
  for (const [method, handler] of Object.entries({
    'memory/list': memoryList,
    'memory/add': memoryAdd,
    'memory/edit': memoryEdit,
    'memory/reinforce': memoryReinforce,
    'memory/forget': batchHandler(forgetAgentMemories),
    'memory/restore': batchHandler(restoreAgentMemories),
    'memory/purge': batchHandler(purgeAgentMemories),
  }))
    register(method, handler)
}
